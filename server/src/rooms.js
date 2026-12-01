import { randomInt } from 'node:crypto';

const CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

const toRoom = (r) => r && ({
  id: r.id, name: r.name, inviteCode: r.invite_code, ownerId: r.owner_id,
  claudeSessionId: r.claude_session_id, transcriptVersion: r.transcript_version,
  createdAt: r.created_at, defaultModel: r.default_model ?? '', defaultEffort: r.default_effort ?? '',
  isPublic: r.is_public !== 0,
});
// 레포 + 코드 상태(없으면 code: null)
const REPO_SELECT = `SELECT r.*, c.base_commit AS cs_base, c.snapshot AS cs_snapshot, c.size AS cs_size,
  c.updated_by AS cs_by, c.updated_at AS cs_at,
  (SELECT COUNT(*) FROM code_parts p WHERE p.repo_id = r.id) AS cs_parts
  FROM room_repos r LEFT JOIN code_states c ON c.repo_id = r.id`;
const toRepo = (r) => r && ({
  id: r.id, name: r.name, remoteUrl: r.remote_url,
  baseBranch: r.base_branch, workBranch: r.work_branch, originBranch: r.origin_branch ?? r.base_branch,
  code: r.cs_snapshot ? {
    baseCommit: r.cs_base, snapshot: r.cs_snapshot, size: r.cs_size, parts: r.cs_parts, updatedBy: r.cs_by, updatedAt: r.cs_at,
  } : null,
});
const repoById = (db, id) => toRepo(db.prepare(`${REPO_SELECT} WHERE r.id = ?`).get(id));

function text(v) {
  const s = String(v ?? '').trim();
  if (!s) throw new Error('INVALID_INPUT');
  return s;
}

const MAX_ROOM_NAME = 100;
function roomName(v) {
  const s = text(v);
  if (s.length > MAX_ROOM_NAME) throw new Error('INVALID_INPUT');
  return s;
}

function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function roomRow(db, roomId) {
  const r = db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
  if (!r) throw new Error('NOT_FOUND');
  return r;
}

function ownedRoom(db, userId, roomId) {
  const r = roomRow(db, roomId);
  if (r.owner_id !== userId) throw new Error('FORBIDDEN');
  return r;
}

function newCode(db) {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_CHARS[randomInt(CODE_CHARS.length)];
    if (!db.prepare('SELECT 1 FROM rooms WHERE invite_code = ?').get(c)) return c;
  }
}

export function isMember(db, userId, roomId) {
  return !!db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?').get(roomId, userId);
}

export function createRoom(db, userId, { name }) {
  name = roomName(name);
  return tx(db, () => {
    const now = Date.now();
    const id = Number(db.prepare(
      'INSERT INTO rooms (name, invite_code, owner_id, created_at) VALUES (?, ?, ?, ?)',
    ).run(name, newCode(db), userId, now).lastInsertRowid);
    db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, userId, now);
    return toRoom(roomRow(db, id));
  });
}

export function joinRoom(db, userId, { inviteCode }) {
  const code = String(inviteCode ?? '').trim().toUpperCase();
  const r = db.prepare('SELECT * FROM rooms WHERE invite_code = ?').get(code);
  if (!r) throw new Error('NOT_FOUND');
  if (!isMember(db, userId, r.id)) {
    db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)')
      .run(r.id, userId, Date.now());
  }
  return toRoom(r);
}

/** 공개 방에 초대 코드 없이 가입(이미 멤버면 그대로). 비공개 방은 FORBIDDEN */
export function joinPublicRoom(db, userId, roomId) {
  const r = roomRow(db, roomId);
  if (r.is_public === 0) throw new Error('FORBIDDEN');
  if (!isMember(db, userId, r.id)) {
    db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)')
      .run(r.id, userId, Date.now());
  }
  return toRoom(r);
}

/** 내가 멤버가 아닌 공개 방(초대 코드는 싣지 않는다) */
export function listPublicRooms(db, userId) {
  return db.prepare(
    `SELECT r.id, r.name, r.created_at, (SELECT COUNT(*) FROM room_members WHERE room_id = r.id) AS n
     FROM rooms r WHERE r.is_public = 1
       AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.user_id = ?)
     ORDER BY r.created_at DESC, r.id DESC`,
  ).all(userId).map((r) => ({ id: r.id, name: r.name, memberCount: r.n, createdAt: r.created_at }));
}

const FORK_BATCH = 2000;
const unfinished = new Set(['queued', 'running', 'injecting', 'held']);
const tick = () => new Promise((resolve) => setImmediate(resolve)); // 한 묶음 뒤 다른 요청이 끼어들게 이벤트 루프를 양보한다

// 갈라내기 1단계(빠름): 새 방·레포 행만 만든다(코드 상태·조각 행은 파일 복사가 끝난 마지막 tx 에서). 새 방은 멤버가 없고 비공개라 끝날 때까지 누구에게도 안 보인다
function forkBegin(db, userId, roomId, name) {
  const src = roomRow(db, roomId);
  if (!isMember(db, userId, roomId)) throw new Error('FORBIDDEN');
  name = roomName(name);
  return tx(db, () => {
    const id = Number(db.prepare(
      `INSERT INTO rooms (name, invite_code, owner_id, claude_session_id, transcript_version,
         default_model, default_effort, fork_pending, is_public, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(name, newCode(db), userId, src.claude_session_id, src.transcript_version,
      src.default_model, src.default_effort, src.claude_session_id ? 1 : 0, Date.now()).lastInsertRowid);
    const members = db.prepare('SELECT user_id, joined_at FROM room_members WHERE room_id = ?').all(roomId);
    // 레포를 하나씩 복사해 옛 id → 새 id 를 만든다
    const repoMap = new Map();
    for (const r of db.prepare('SELECT * FROM room_repos WHERE room_id = ? ORDER BY id').all(roomId)) {
      const newId = Number(db.prepare(
        `INSERT INTO room_repos (room_id, name, remote_url, base_branch, work_branch, origin_branch)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, r.name, r.remote_url, r.base_branch, r.work_branch, r.origin_branch).lastInsertRowid);
      repoMap.set(r.id, newId);
    }
    return { id, srcId: roomId, srcName: src.name, members, repoMap };
  });
}

// 채팅 기록을 afterId 뒤로 limit 행만 옮긴다(한 묶음 = 한 트랜잭션). 아직 끝나지 않은 요청(과 그 답·끼워 넣은 글)은 원래 방에서 끝날 일이라 뺀다.
// 이미 옮긴 글은 건너뛰고, 처음 뺀 끝나지 않은 요청 바로 앞 id 를 st.retryFrom 에 남긴다(다시 옮길 때 거기서부터).
// 다음 묶음을 시작할 id 를 돌려주고, 더 없으면 null
function forkCopyBatch(db, srcId, newId, afterId, st, limit) {
  const { msgMap } = st;
  const rows = db.prepare('SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id LIMIT ?').all(srcId, afterId, limit);
  if (!rows.length) return null;
  const copyMsg = db.prepare(
    `INSERT INTO messages (room_id, user_id, kind, body, status, request_id, error, queued_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  tx(db, () => {
    for (const m of rows) {
      if (msgMap.has(m.id)) continue;
      if (unfinished.has(m.status)) { st.retryFrom ??= m.id - 1; continue; }
      if (m.request_id != null && !msgMap.has(m.request_id)) continue; // 부모가 빠졌거나 다른 방 것
      msgMap.set(m.id, Number(copyMsg.run(newId, m.user_id, m.kind, m.body, m.status, m.request_id == null ? null : msgMap.get(m.request_id),
        m.error, m.queued_at, m.created_at).lastInsertRowid));
    }
  });
  return rows.at(-1).id;
}

/**
 * 방 멤버가 이 방의 설정·멤버·대화 세션·채팅 기록을 이어 받는 새 방을 만든다(방장=요청자).
 * 큰 방이 서버를 멈추지 않도록 채팅 기록은 묶음으로 나눠 옮기고(묶음 사이에 이벤트 루프 양보), 새 방은 끝나야 멤버에게 보인다.
 * copyFiles(새 방 id, 옛 레포 id → 새 레포 id Map)는 비동기여도 된다. 실패하면 새 방 행을 지우고 removeFiles(새 방 id)로 폴더도 지운 뒤 예외를 그대로 던진다
 * (대화 원본·조각 파일과 채팅 기록·코드 행이 서로 다른 시점 것이 되지 않게, 채팅·파일을 복사하는 동안 원래 방의 세션·버전·코드 체인이 바뀌면
 *  채팅은 이어서, 파일은 다시 복사한다. 코드 행은 파일 복사가 끝난 뒤 바뀌지 않은 것을 확인한 같은 틱에 옮긴다)
 */
export async function forkRoom(db, userId, roomId, { name, copyFiles, removeFiles, batch = FORK_BATCH }) {
  const b = forkBegin(db, userId, roomId, name);
  try {
    const code = db.prepare(
      `SELECT r.id, c.snapshot, (SELECT group_concat(seq) FROM code_parts p WHERE p.repo_id = r.id) AS seqs
       FROM room_repos r LEFT JOIN code_states c ON c.repo_id = r.id WHERE r.room_id = ? ORDER BY r.id`,
    );
    const snap = () => {
      const r = roomRow(db, roomId); // 복사하는 사이 원래 방이 지워졌으면 NOT_FOUND
      return { session: r.claude_session_id, version: r.transcript_version, code: JSON.stringify(code.all(roomId)) };
    };
    const st = { msgMap: new Map(), retryFrom: null };
    let from = 0;
    let before = snap(); // 채팅을 옮기기 전 값(옮기는 사이 실행이 끝나면 아래에서 달라진다)
    for (let tries = 0; ; tries++) {
      st.retryFrom = null;
      let last = from;
      for (let after = from; after !== null;) {
        last = after;
        after = forkCopyBatch(db, roomId, b.id, after, st, batch);
        await tick();
      }
      from = st.retryFrom ?? last; // 다음엔 뺐던 끝나지 않은 요청부터(끝났으면 이번엔 들어간다)
      await copyFiles?.(b.id, b.repoMap);
      const after = snap();
      if (after.session === before.session && after.version === before.version && after.code === before.code) break;
      if (tries >= 2) throw new Error('INTERNAL'); // 실행이 계속 끝나는 중이라 일관된 대화 원본을 못 잡음
      before = after;
    }
    return tx(db, () => {
      roomRow(db, roomId);
      for (const [oldRepo, newRepo] of b.repoMap) {
        db.prepare(
          `INSERT INTO code_states (repo_id, base_commit, snapshot, size, updated_by, updated_at)
           SELECT ?, base_commit, snapshot, size, updated_by, updated_at FROM code_states WHERE repo_id = ?`,
        ).run(newRepo, oldRepo);
        db.prepare(
          `INSERT INTO code_parts (repo_id, seq, prev_snapshot, snapshot, base_commit, size, created_at)
           SELECT ?, seq, prev_snapshot, snapshot, base_commit, size, created_at FROM code_parts WHERE repo_id = ?`,
        ).run(newRepo, oldRepo);
      }
      db.prepare('UPDATE rooms SET claude_session_id = ?, transcript_version = ?, fork_pending = ?, is_public = 1 WHERE id = ?')
        .run(before.session, before.version, before.session ? 1 : 0, b.id);
      const addMember = db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)');
      for (const m of b.members) addMember.run(b.id, m.user_id, m.joined_at);
      db.prepare("INSERT INTO messages (room_id, user_id, kind, body, created_at) VALUES (?, NULL, 'notice', ?, ?)")
        .run(b.id, `${b.srcName} 방에서 갈라졌어요`, Date.now());
      return toRoom(roomRow(db, b.id));
    });
  } catch (e) {
    await dropRoomRows(db, b.id).catch(() => {}); // 반쯤 만든 방을 남기지 않는다
    await Promise.resolve(removeFiles?.(b.id)).catch(() => {});
    throw e;
  }
}

export function leaveRoom(db, userId, roomId) {
  tx(db, () => {
    const r = roomRow(db, roomId);
    if (!isMember(db, userId, roomId)) throw new Error('NOT_FOUND');
    db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').run(roomId, userId);
    db.prepare('DELETE FROM room_places WHERE room_id = ? AND user_id = ?').run(roomId, userId);
    if (r.owner_id !== userId) return;
    const next = db.prepare(
      'SELECT user_id FROM room_members WHERE room_id = ? ORDER BY joined_at, user_id LIMIT 1',
    ).get(roomId);
    if (next) db.prepare('UPDATE rooms SET owner_id = ? WHERE id = ?').run(next.user_id, roomId);
  });
}

export function renameRoom(db, userId, roomId, { name }) {
  ownedRoom(db, userId, roomId);
  db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(roomName(name), roomId);
  return toRoom(roomRow(db, roomId));
}

const MODEL = /^(|opus|sonnet|haiku|fable|claude-[a-z0-9.-]+)$/;
const EFFORT = /^(|low|medium|high|xhigh|max)$/;

/** 방 기본 모델·노력 단계·공개 여부(방장만). 주지 않은 값은 그대로 둔다 */
export function setRoomSettings(db, userId, roomId, { defaultModel, defaultEffort, isPublic }) {
  const r = ownedRoom(db, userId, roomId);
  const pick = (v, re, old) => {
    if (v === undefined) return old ?? '';
    if (typeof v !== 'string' || !re.test(v)) throw new Error('INVALID_INPUT');
    return v;
  };
  const model = pick(defaultModel, MODEL, r.default_model);
  const effort = pick(defaultEffort, EFFORT, r.default_effort);
  if (isPublic !== undefined && typeof isPublic !== 'boolean') throw new Error('INVALID_INPUT');
  const pub = isPublic === undefined ? r.is_public : Number(isPublic);
  db.prepare('UPDATE rooms SET default_model = ?, default_effort = ?, is_public = ? WHERE id = ?').run(model, effort, pub, roomId);
  return toRoom(roomRow(db, roomId));
}

export function regenerateInvite(db, userId, roomId) {
  ownedRoom(db, userId, roomId);
  db.prepare('UPDATE rooms SET invite_code = ? WHERE id = ?').run(newCode(db), roomId);
  return toRoom(roomRow(db, roomId));
}

const DELETE_BATCH = 5000;

// 방 행과 딸린 행을 지운다. 메시지가 많으면 한 번에 cascade 하는 동안 서버가 멈추므로 먼저 묶음으로 나눠 지운다
async function dropRoomRows(db, roomId, batch = DELETE_BATCH) {
  const del = db.prepare('DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE room_id = ? LIMIT ?)');
  while (Number(del.run(roomId, batch).changes) === batch) await tick();
  db.prepare('DELETE FROM rooms WHERE id = ?').run(roomId);
}

/**
 * 방장이 방을 지운다. 멤버를 먼저 빼 방을 안 보이게(접근 불가) 한 뒤 메시지를 묶음으로 지운다.
 * afterHidden 은 멤버를 뺀 직후(무거운 삭제 전) 불린다 — 호출부가 멤버에게 알릴 때 쓴다
 */
export async function deleteRoom(db, userId, roomId, { afterHidden, batch } = {}) {
  ownedRoom(db, userId, roomId);
  tx(db, () => {
    db.prepare('UPDATE rooms SET is_public = 0 WHERE id = ?').run(roomId);
    db.prepare('DELETE FROM room_members WHERE room_id = ?').run(roomId);
    // 지우는 동안 대기열이 이 방 요청을 실행 배정하지 않게 진행 중 요청부터 지운다
    db.prepare("DELETE FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status IN ('queued', 'running', 'injecting', 'held')").run(roomId);
  });
  afterHidden?.();
  await dropRoomRows(db, roomId, batch);
}

export function listRooms(db, userId) {
  return db.prepare(
    `SELECT r.*, COALESCE(p.pinned, 0) AS p_pinned, p.category_id AS p_category, COALESCE(p.position, 0) AS p_position,
       COALESCE((SELECT created_at FROM messages WHERE room_id = r.id ORDER BY id DESC LIMIT 1), r.created_at) AS last_activity
     FROM rooms r JOIN room_members m ON m.room_id = r.id
     LEFT JOIN room_places p ON p.room_id = r.id AND p.user_id = ?
     WHERE m.user_id = ? ORDER BY r.created_at DESC, r.id DESC`,
  ).all(userId, userId).map((r) => ({
    ...toRoom(r), pinned: r.p_pinned !== 0, categoryId: r.p_category, position: r.p_position, lastActivityAt: r.last_activity,
  }));
}

const toCategory = (c) => c && ({ id: c.id, name: c.name, position: c.position, collapsed: c.collapsed !== 0 });
const ownCategory = (db, userId, id) => {
  const c = db.prepare('SELECT * FROM room_categories WHERE id = ? AND user_id = ?').get(id, userId);
  if (!c) throw new Error('NOT_FOUND');
  return c;
};
function categoryName(v) {
  const s = text(v);
  if (s.length > 40) throw new Error('INVALID_INPUT');
  return s;
}
const finite = (v) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('INVALID_INPUT');
  return v;
};

export function listCategories(db, userId) {
  return db.prepare('SELECT * FROM room_categories WHERE user_id = ? ORDER BY position, id').all(userId).map(toCategory);
}

export function createCategory(db, userId, { name }) {
  name = categoryName(name);
  const max = db.prepare('SELECT MAX(position) AS m FROM room_categories WHERE user_id = ?').get(userId).m;
  const id = Number(db.prepare('INSERT INTO room_categories (user_id, name, position) VALUES (?, ?, ?)')
    .run(userId, name, (max ?? 0) + 1).lastInsertRowid);
  return toCategory(ownCategory(db, userId, id));
}

export function updateCategory(db, userId, id, { name, collapsed, position }) {
  const c = ownCategory(db, userId, id);
  if (collapsed !== undefined && typeof collapsed !== 'boolean') throw new Error('INVALID_INPUT');
  db.prepare('UPDATE room_categories SET name = ?, collapsed = ?, position = ? WHERE id = ?').run(
    name === undefined ? c.name : categoryName(name),
    collapsed === undefined ? c.collapsed : Number(collapsed),
    position === undefined ? c.position : finite(position),
    id,
  );
  return toCategory(ownCategory(db, userId, id));
}

export function deleteCategory(db, userId, id) {
  ownCategory(db, userId, id);
  db.prepare('DELETE FROM room_categories WHERE id = ?').run(id); // 안의 방은 category_id 가 비어 분류 안 됨
}

/** 내 목록에서 이 방의 자리(고정·카테고리·순서). 행이 없으면 만든다 */
export function placeRoom(db, userId, roomId, { pinned, categoryId, position }) {
  if (!isMember(db, userId, roomId)) throw new Error('FORBIDDEN');
  if (typeof pinned !== 'boolean') throw new Error('INVALID_INPUT');
  position = finite(position);
  if (categoryId !== null) {
    if (!Number.isInteger(categoryId)) throw new Error('INVALID_INPUT');
    ownCategory(db, userId, categoryId);
  }
  db.prepare(
    `INSERT INTO room_places (user_id, room_id, category_id, pinned, position) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, room_id) DO UPDATE SET category_id = excluded.category_id,
       pinned = excluded.pinned, position = excluded.position`,
  ).run(userId, roomId, categoryId, Number(pinned), position);
}

export function getRoomState(db, userId, roomId) {
  const r = roomRow(db, roomId);
  if (!isMember(db, userId, roomId)) throw new Error('FORBIDDEN');
  const members = db.prepare(
    `SELECT u.id, u.name, m.joined_at FROM room_members m JOIN users u ON u.id = m.user_id
     WHERE m.room_id = ? ORDER BY m.joined_at, u.id`,
  ).all(roomId).map((m) => ({
    userId: m.id, name: m.name, joinedAt: m.joined_at, isOwner: m.id === r.owner_id,
  }));
  const repos = db.prepare(`${REPO_SELECT} WHERE r.room_id = ? ORDER BY r.id`).all(roomId).map(toRepo);
  return { room: toRoom(r), members, repos };
}

/** 레포의 코드 상태 행과 조각 행(체인)을 모두 지운다. 코드 상태가 있었으면 true. 조각 파일은 호출부가 지운다 */
function dropCode(db, repoId) {
  db.prepare('DELETE FROM code_parts WHERE repo_id = ?').run(repoId);
  return db.prepare('DELETE FROM code_states WHERE repo_id = ?').run(repoId).changes > 0;
}

/**
 * 기준 브랜치를 바꾸고(처음 갈라진 곳도 새 기준으로) 코드 상태·체인을 지운다. 바뀌었으면 true.
 * 조각 파일은 호출부가 지운다
 */
function resetBase(db, repoId, base) {
  const r = db.prepare('SELECT base_branch FROM room_repos WHERE id = ?').get(repoId);
  if (r.base_branch === base) return false;
  db.prepare('UPDATE room_repos SET base_branch = ?, origin_branch = ? WHERE id = ?').run(base, base, repoId);
  dropCode(db, repoId);
  return true;
}

// 브랜치 이름: 기존 text() 규칙(공백 제거·빈 값 금지)에 더해, 다른 사람 맥에서 git 옵션으로 읽히지 않게 - 로 시작하는 것을 막는다
function branchName(v) {
  const s = text(v);
  if (s.startsWith('-')) throw new Error('INVALID_INPUT');
  return s;
}

const repoNameOf = (url) => url.replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/, '');

/**
 * 방 도구(room.repo_set)의 레포 추가·수정. 요청자 확인은 호출부(ws)가 한다.
 * repoId 가 있으면 이 방의 그 레포 수정(안 준 name·workBranch 는 그대로), 없으면 새 레포(같은 remoteUrl 이 있어도 추가).
 * 기준 브랜치나 원격이 바뀌면 코드 상태·체인을 비운다 — 조각 파일 삭제·알림은 호출부 몫(codeCleared)
 * @returns {{repo: object, codeCleared: boolean}}
 */
export function setRepo(db, roomId, { repoId, remoteUrl, name, baseBranch, workBranch }) {
  roomRow(db, roomId);
  const url = text(remoteUrl);
  const base = branchName(baseBranch);
  if (workBranch != null && typeof workBranch !== 'string') throw new Error('INVALID_INPUT');
  const work = workBranch == null ? undefined : workBranch.trim() === '' ? '' : branchName(workBranch);
  const nm = name === undefined || name === null ? undefined : text(name);
  return tx(db, () => {
    if (repoId === undefined || repoId === null) {
      const id = Number(db.prepare(
        `INSERT INTO room_repos (room_id, name, remote_url, base_branch, work_branch, origin_branch)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(roomId, nm ?? text(repoNameOf(url)), url, base, work ?? '', base).lastInsertRowid);
      return { repo: repoById(db, id), codeCleared: false };
    }
    const old = db.prepare('SELECT * FROM room_repos WHERE id = ? AND room_id = ?').get(Number(repoId), roomId);
    if (!old) throw new Error('INVALID_INPUT');
    db.prepare('UPDATE room_repos SET name = ?, remote_url = ?, work_branch = ? WHERE id = ?')
      .run(nm ?? old.name, url, work ?? old.work_branch, old.id);
    let codeCleared = resetBase(db, old.id, base);
    if (url !== old.remote_url && dropCode(db, old.id)) codeCleared = true;
    return { repo: repoById(db, old.id), codeCleared };
  });
}

/** 방 도구(room.repo_remove)의 레포 빼기. 이 방 레포가 아니면 INVALID_INPUT */
export function removeRoomRepo(db, roomId, repoId) {
  const r = db.prepare('DELETE FROM room_repos WHERE id = ? AND room_id = ?').run(Number(repoId), roomId);
  if (!r.changes) throw new Error('INVALID_INPUT');
}

const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const UPLOAD_ID = /^[0-9a-f]{16,64}$/;
const num = (v) => {
  if (!Number.isInteger(v)) throw new Error('INVALID_INPUT');
  return v;
};

/**
 * RUN_FINISH 의 codeStates 검사·해석(아무것도 옮기지 않는다). 어기면 INVALID_INPUT.
 * 조각은 HTTP 로 먼저 올라가 있어야 한다: uploadId 형식과 그 방의 임시 파일 존재를 확인하고, 같은 uploadId 를 두 번 쓰면 거부한다.
 * prevSnapshot 은 이어 붙일 이전 스냅샷(null 이면 체인을 새로 시작).
 * snapshot·uploadId 가 둘 다 null 이면 코드 상태 비우기(uploadId: null)
 * @returns {{repoId: number, baseBranch: string, baseCommit?: string, snapshot?: string, prevSnapshot?: string|null, uploadId: string|null}[]}
 */
export function checkCodeStates(files, roomId, list) {
  if (!Array.isArray(list)) throw new Error('INVALID_INPUT');
  const used = new Set();
  return list.map((e) => {
    if (!e || typeof e.baseBranch !== 'string') throw new Error('INVALID_INPUT');
    const repoId = num(e.repoId);
    if (e.snapshot === null && e.uploadId === null) return { repoId, baseBranch: e.baseBranch, uploadId: null };
    if (typeof e.baseCommit !== 'string' || !COMMIT_ID.test(e.baseCommit)
      || typeof e.snapshot !== 'string' || !COMMIT_ID.test(e.snapshot)
      || (e.prevSnapshot !== null && (typeof e.prevSnapshot !== 'string' || !COMMIT_ID.test(e.prevSnapshot)))
      || typeof e.uploadId !== 'string' || !UPLOAD_ID.test(e.uploadId)
      || used.has(e.uploadId) || !files.hasUpload(roomId, e.uploadId)) throw new Error('INVALID_INPUT');
    used.add(e.uploadId);
    return {
      repoId, baseBranch: e.baseBranch, baseCommit: e.baseCommit, snapshot: e.snapshot,
      prevSnapshot: e.prevSnapshot, uploadId: e.uploadId,
    };
  });
}

/** RUN_FINISH 의 promotedRepoIds 검사 */
export function checkPromoted(list) {
  if (!Array.isArray(list)) throw new Error('INVALID_INPUT');
  return list.map(num);
}

/**
 * push 로 작업 브랜치가 원격에 생긴 레포: 기준 = 작업 브랜치, 작업 = 비움(처음 갈라진 곳은 그대로), 코드 상태·체인 삭제
 * (다음 업로드가 새 기준에서 prevSnapshot null 로 새로 시작한다).
 * 작업 브랜치가 비었거나 이 방 레포가 아니면 건너뛴다. 호출부의 트랜잭션 안에서 쓴다
 * @returns {number[]} 승격한 레포 id(조각 파일 삭제·알림은 호출부 몫)
 */
export function applyPromotions(db, roomId, ids) {
  return ids.filter((id) => {
    const r = db.prepare(
      "UPDATE room_repos SET base_branch = work_branch, work_branch = '' WHERE id = ? AND room_id = ? AND work_branch != ''",
    ).run(id, roomId);
    if (r.changes) dropCode(db, id);
    return r.changes > 0;
  });
}

/**
 * checkCodeStates 를 통과한 값을 DB 에만 반영한다(호출부의 트랜잭션 안에서 쓴다). 파일은 건드리지 않고, 해야 할 파일 작업을 ops 로 돌려준다
 * — 트랜잭션이 COMMIT 된 뒤에 runFileOps 로 실행해야 롤백됐을 때 이미 지운 파일이 없다.
 * - 이 방 레포가 아니거나 서버의 지금 기준 브랜치가 다르면(실행 중 기준이 바뀜) 건너뛰고 임시 파일은 지운다
 * - 비우기 항목: 체인 전체(행·파일) 삭제
 * - prevSnapshot null: 체인을 모두 지우고 seq 1 로 새로 시작
 * - prevSnapshot 이 서버의 지금 snapshot 과 같으면 다음 seq 로 이어 붙임, 다르면(어긋남) 건너뛰고 임시 파일 삭제
 * 코드 상태 행은 최신 snapshot·기준 커밋과 체인 전체 크기(합)를 담는다
 * @returns {{changed: number[], skipped: number[], ops: object[]}} changed: 바뀐 레포 id, skipped: 적용하지 않고 건너뛴 레포 id,
 *   ops: 순서대로 실행할 파일 작업({op: 'removeParts'|'removeUpload'|'adopt', ...})
 */
export function applyCodeStates(db, files, roomId, userId, entries) {
  const changed = [];
  const skipped = new Set();
  const ops = [];
  for (const e of entries) {
    const row = db.prepare('SELECT id, base_branch FROM room_repos WHERE id = ? AND room_id = ?').get(e.repoId, roomId);
    if (!row || row.base_branch !== e.baseBranch) {
      if (e.uploadId) ops.push({ op: 'removeUpload', uploadId: e.uploadId });
      skipped.add(e.repoId);
      continue;
    }
    if (!e.uploadId) {
      dropCode(db, row.id);
      ops.push({ op: 'removeParts', repoId: row.id });
      changed.push(row.id);
      continue;
    }
    const cur = db.prepare('SELECT snapshot FROM code_states WHERE repo_id = ?').get(row.id);
    let seq = 1;
    if (e.prevSnapshot === null) {
      dropCode(db, row.id);
      ops.push({ op: 'removeParts', repoId: row.id });
    } else if (cur && cur.snapshot === e.prevSnapshot) {
      seq = db.prepare('SELECT MAX(seq) AS m FROM code_parts WHERE repo_id = ?').get(row.id).m + 1;
    } else {
      ops.push({ op: 'removeUpload', uploadId: e.uploadId });
      skipped.add(e.repoId);
      continue;
    }
    const size = files.uploadSize(roomId, e.uploadId);
    ops.push({ op: 'adopt', repoId: row.id, seq, uploadId: e.uploadId });
    const now = Date.now();
    db.prepare(
      `INSERT INTO code_parts (repo_id, seq, prev_snapshot, snapshot, base_commit, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, seq, e.prevSnapshot, e.snapshot, e.baseCommit, size, now);
    const total = db.prepare('SELECT SUM(size) AS s FROM code_parts WHERE repo_id = ?').get(row.id).s;
    db.prepare(
      `INSERT INTO code_states (repo_id, base_commit, snapshot, size, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id) DO UPDATE SET base_commit = excluded.base_commit, snapshot = excluded.snapshot,
         size = excluded.size, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(row.id, e.baseCommit, e.snapshot, total, userId, now);
    changed.push(row.id);
  }
  return { changed, skipped: [...skipped], ops };
}

/** applyCodeStates 가 돌려준 파일 작업을 순서대로 실행한다. 하나가 실패해도 나머지는 계속한다(DB 는 이미 커밋됨) */
export function runFileOps(files, roomId, ops) {
  for (const o of ops) {
    try {
      if (o.op === 'removeParts') files.removeParts(roomId, o.repoId);
      else if (o.op === 'removeUpload') files.removeUpload(roomId, o.uploadId);
      else files.adoptUpload(roomId, o.repoId, o.seq, o.uploadId);
    } catch (e) {
      console.error('파일 작업 실패', o, e);
    }
  }
}

/** 이 레포의 조각 목록(seq 순). 없으면 빈 배열 */
export function listCodeParts(db, repoId) {
  return db.prepare('SELECT * FROM code_parts WHERE repo_id = ? ORDER BY seq').all(repoId).map((p) => ({
    seq: p.seq, prevSnapshot: p.prev_snapshot, snapshot: p.snapshot, baseCommit: p.base_commit, size: p.size,
  }));
}

/**
 * 실행 중(running)인 Claude 요청의 요청자 본인이고 아직 방 멤버인지 확인한다. 아니면 FORBIDDEN
 * @returns {{requestId: number, roomId: number}}
 */
export function ownRunningRequest(db, userId, requestId) {
  const r = db.prepare(
    "SELECT user_id, room_id FROM messages WHERE id = ? AND kind = 'claude_request' AND status = 'running'",
  ).get(Number(requestId));
  if (!r || r.user_id !== userId || !isMember(db, userId, r.room_id)) throw new Error('FORBIDDEN');
  return { requestId: Number(requestId), roomId: r.room_id };
}

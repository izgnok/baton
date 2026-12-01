import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MSG } from '@baton/shared/protocol.js';
import { setRepoPath, addReadDirs, setCodeApplied, batonHome } from './localConfig.js';
import { scanRepos, matchRepo, detectReadDirs } from './repoIndex.js';
import { claudeAuthStatus } from './claudeAuth.js';
import { cloneRepo as gitClone, preflight, checkRepo, safeDirName } from './runner/preflight.js';
import { worktreePath, removeWorktree, discardWorktree, repairWorktree } from './runner/worktree.js';
import { syncRepoCode, updateRoomRef } from './runner/codeSync.js';
import { snapshot as stateSnapshot } from './runner/codeState.js';

/**
 * 방 레포: 원본 연결(자동 연결·자동 clone·홈 훑기), 방 사본 맞추기·준비·치우기, 작업 폴더 정리, 내 연결 요약 알림
 * @param {object} ctx createService 가 만든 공유 상태(service.js 참고)
 */
export function createRepos(ctx) {
  const { roomCache, runningRooms, toRenderer, updateConfig, fetchState, stateOf } = ctx;

  // 레포를 연결하고, 그 위쪽의 CLAUDE.md·.claude 폴더를 함께 읽는 폴더에 넣는다
  function linkLocal(roomId, repoId, localPath) {
    updateConfig((c) => addReadDirs(setRepoPath(c, roomId, repoId, localPath), roomId, detectReadDirs(localPath, os.homedir())));
  }

  // 연결 안 된 방 레포 중 내 PC 레포 목록에 같은 원격 주소가 있는 것을 자동 연결한다. 바뀌었으면 true
  function autoLink(roomId, state) {
    let changed = false;
    for (const repo of state.repos) {
      if (ctx.config.rooms[roomId]?.repos?.[repo.id]) continue;
      const found = matchRepo(ctx.config.repoIndex, repo.remoteUrl);
      if (!found) continue;
      linkLocal(roomId, repo.id, found);
      changed = true;
    }
    return changed;
  }

  // 사본이 마지막으로 맞춰진 서버 스냅샷을 이 맥 설정에 기록한다(바뀌었을 때만)
  function setApplied(roomId, repoId, snapshot) {
    if ((ctx.config.rooms[roomId]?.code?.[repoId] ?? null) === (snapshot ?? null)) return;
    updateConfig((c) => setCodeApplied(c, roomId, repoId, snapshot));
  }

  // 서버가 방 상태를 알렸다: 캐시를 바꾸고 자동 연결·홈 훑기·자동 clone·사본 준비를 건다
  function onRoomState(state) {
    const roomId = state.room.id;
    const names = (s) => JSON.stringify(s?.repos.map((r) => [r.id, r.name]));
    const prev = roomCache.get(roomId);
    const renamed = names(prev) !== names(state);
    roomCache.set(roomId, state);
    const linked = autoLink(roomId, state);
    if (linked) toRenderer('rooms:event', { type: 'local.repos', roomId });
    if (linked || renamed) sendMemberStatus(roomId);
    rescanIfMissing();
    cloneMissing(roomId, state);
    if (prev) onReposChanged(roomId, prev, state);
  }

  // ---- 공유 사본 맞추기 ----
  const codeSyncs = new Map(); // `${방}:${레포}` → 줄 끝 작업(같은 레포 맞추기는 하나씩)
  const afterRun = new Map(); // 방 id → Map(작업 이름 → 함수): 이 방이 이 맥에서 실행 중일 때 끝난 뒤로 미룬 일(같은 이름은 마지막 것만)
  const preparing = new Set(); // 사본을 미리 준비하는 중인 `${방}:${레포}` (레포 카드의 받는 중 표시)

  // 이 방에서 진행 중인 사본 맞추기가 모두 끝나기를 기다린다(실패해도)
  const waitCopies = (roomId) => Promise.allSettled([...codeSyncs].filter(([k]) => k.startsWith(`${roomId}:`)).map(([, j]) => j));

  // 이 방의 실행이 모두 끝났다: 실행 중에 미뤄 둔 일(다른 멤버의 변경·레포 변경)을 한다
  function flushAfterRun(roomId) {
    for (const fn of afterRun.get(roomId)?.values() ?? []) fn();
    afterRun.delete(roomId);
  }

  // 이 방이 이 맥에서 실행 중이면(작업 폴더가 실행 시작 때 고정이라 사본을 건드리면 안 된다) 끝난 뒤에, 아니면 바로 한다
  function whenIdle(roomId, name, fn) {
    if (!runningRooms.has(roomId)) return void fn();
    if (!afterRun.has(roomId)) afterRun.set(roomId, new Map());
    afterRun.get(roomId).set(name, fn);
  }

  /**
   * 방 레포 사본을 지금 서버 상태로 맞춘다. background: 알림 때 — 직접 고친 사본이면 합치지 않고 local_changes 로 알린다
   * fresh: 서버에서 방 상태를 다시 받아 쓴다
   */
  function syncCopy(roomId, repoId, { background = false, fresh = false } = {}) {
    const key = `${roomId}:${repoId}`;
    const job = (codeSyncs.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (fresh) roomCache.set(roomId, await fetchState(roomId));
      const repo = (await stateOf(roomId)).repos.find((r) => r.id === repoId);
      const sourcePath = ctx.config.rooms[roomId]?.repos?.[repoId];
      if (!repo || !sourcePath) throw new Error('NOT_FOUND');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-code-'));
      try {
        const r = await syncRepoCode({
          http: ctx.client.http, roomId, repo, sourcePath, worktree: worktreePath(roomId, repo),
          lastApplied: ctx.config.rooms[roomId]?.code?.[repoId] ?? null, tmpDir, background,
        });
        if (r.status === 'ok') setApplied(roomId, repoId, r.snapshot);
        return r;
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
    codeSyncs.set(key, job);
    job.catch(() => {}).finally(() => { if (codeSyncs.get(key) === job) codeSyncs.delete(key); });
    return job;
  }

  // 알림으로 맞춘다. 이 맥에 그 방 사본이 없으면 다음 실행이 만든다. 결과는 화면에 알린다
  async function syncCopyInBackground(roomId, repoId) {
    let status;
    try {
      const repo = (await stateOf(roomId)).repos.find((r) => r.id === repoId);
      if (!repo || !fs.existsSync(worktreePath(roomId, repo))) return;
      // 알림이 방 상태보다 먼저 올 수 있어(기준 브랜치가 바뀐 때) 방 상태를 다시 받아 쓴다
      status = (await syncCopy(roomId, repoId, { background: true, fresh: true })).status;
    } catch (e) {
      console.error('사본 맞추기 실패', e);
      status = 'failed';
    }
    toRenderer('rooms:event', { type: 'local.code', roomId, repoId, status });
  }

  // 다른 멤버가 사본을 바꿨다. 이 방이 이 맥에서 실행 중이면 끝난 뒤에 맞춘다
  function onCodeChanged(m) {
    const roomId = Number(m.roomId);
    const repoId = Number(m.repoId);
    if (m.userId === ctx.config.user?.id || !ctx.config.rooms[roomId]?.repos?.[repoId]) return; // 내가 올린 것·원본이 없는 레포
    whenIdle(roomId, `sync:${repoId}`, () => syncCopyInBackground(roomId, repoId));
  }

  // 레포가 새로 생기거나 기준 브랜치가 바뀌면 각 맥이 뒤에서 사본을 준비하고, 방에서 빠진 레포는 사본을 치운다.
  // 요청한 맥도 같은 경로다(서버는 방 상태를 알린 뒤 방 도구 응답을 보낸다) — 실행 중이면 끝난 뒤
  function onReposChanged(roomId, prev, state) {
    if (process.env.BATON_SCREENSHOT) return;
    const before = new Map(prev.repos.map((r) => [r.id, r]));
    for (const repo of state.repos) {
      if (before.get(repo.id)?.baseBranch !== repo.baseBranch) whenIdle(roomId, `prepare:${repo.id}`, () => prepareCopy(roomId, repo.id));
    }
    const left = prev.repos.filter((r) => !state.repos.some((x) => x.id === r.id));
    if (left.length) whenIdle(roomId, `drop:${left.map((r) => r.id)}`, () => dropCopies(roomId, left));
  }

  // 방 레포 사본을 만들고 서버 코드 상태로 맞춘다. 원본을 자동으로 받는 중이면 끝난 뒤. 실패해도 다음 실행이 다시 한다
  async function prepareCopy(roomId, repoId) {
    const key = `${roomId}:${repoId}`;
    await cloneChain.catch(() => {});
    if (!ctx.config.rooms[roomId]?.repos?.[repoId]) return; // 원본이 없고 자동으로도 못 받는 환경
    preparing.add(key);
    toRenderer('rooms:event', { type: 'local.repos', roomId });
    let status = 'ok';
    try {
      status = (await syncCopy(roomId, repoId, { fresh: true })).status;
    } catch (e) {
      if (e.message === 'NOT_FOUND') return; // 그 사이 빠진 레포
      console.error('사본 준비 실패', e);
      status = 'failed';
    } finally {
      preparing.delete(key);
      toRenderer('rooms:event', { type: 'local.repos', roomId });
    }
    if (status !== 'ok') toRenderer('rooms:event', { type: 'local.code', roomId, repoId, status });
  }

  // 방에서 빠진 레포의 사본 폴더와 원본의 사본 등록·이름표를 지운다. 서버에 올리지 않은 변경이 있으면 남기고 알린다
  async function dropCopies(roomId, repos) {
    const kept = [];
    for (const repo of repos) {
      await codeSyncs.get(`${roomId}:${repo.id}`)?.catch(() => {});
      try {
        await removeCopyOf(roomId, repo);
        await updateRoomRef({ sourcePath: ctx.config.rooms[roomId]?.repos?.[repo.id], roomId, repoId: repo.id, snapshot: null });
      } catch (e) {
        kept.push({ repoId: repo.id, name: repo.name, path: worktreePath(roomId, repo), reason: e.reason ?? 'FAILED' });
      }
    }
    if (kept.length) toRenderer('rooms:event', { type: 'local.worktreesKept', roomId, kept });
  }

  // 사본 폴더를 지운다(방 도구). 서버에 올리지 않은 변경(마지막으로 맞춘 상태와 다른 내용)이 있으면 던진다
  async function removeCopy(roomId, repoId) {
    const repo = (await stateOf(roomId)).repos.find((r) => r.id === repoId);
    if (repo) await removeCopyOf(roomId, repo);
  }

  async function removeCopyOf(roomId, repo) {
    const repoId = repo.id;
    const wt = worktreePath(roomId, repo);
    const last = ctx.config.rooms[roomId]?.code?.[repoId] ?? null;
    if (fs.existsSync(wt)) {
      const sourcePath = ctx.config.rooms[roomId]?.repos?.[repoId];
      const read = () => stateSnapshot({ worktree: wt, base: `origin/${repo.baseBranch}`, prev: last });
      // 원본 폴더를 옮겨 사본이 깨졌으면 고쳐 보고, 그래도 못 읽으면 "올리지 않은 변경"이라고 하지 않고 읽지 못했다고 알린다
      let s = await read().catch(() => null);
      if (!s && await repairWorktree({ sourcePath, worktreePath: wt })) s = await read().catch(() => null);
      if (!s) throw Object.assign(new Error('이 PC 사본을 읽지 못했어요(원본 폴더를 옮겼거나 사본이 깨졌을 수 있어요). 사본 폴더를 직접 확인해 주세요'), { reason: 'FAILED' });
      if (last ? !s.same : !s.empty) throw Object.assign(new Error('이 PC 사본에 서버에 올리지 않은 변경이 있어요. 먼저 실행을 한 번 더 하거나 push 해 주세요'), { reason: 'DIRTY' });
    }
    await discardWorktree({ sourcePath: ctx.config.rooms[roomId]?.repos?.[repoId], worktreePath: wt });
    setApplied(roomId, repoId, null);
  }

  // ---- 자동 clone ----
  const cloneFailed = new Set(); // 실패한 `${방}:${레포}:${원격}` (앱을 다시 켜기 전까지 자동으로는 다시 안 한다. 실행 때는 다시 시도한다)
  const cloneQueued = new Set();
  const cloning = new Set(); // 지금 받는 중인 `${방}:${레포}` (레포 카드의 받는 중 표시)
  let cloneChain = Promise.resolve(); // 한 번에 하나

  // 내 PC 에서 찾은 같은 원격의 레포가 있으면 그것을, 없으면 받아서 이 방 레포에 연결한다
  async function cloneSource(roomId, repo) {
    let localPath = matchRepo(ctx.config.repoIndex, repo.remoteUrl);
    if (!localPath) {
      const key = `${roomId}:${repo.id}`;
      cloning.add(key);
      toRenderer('rooms:event', { type: 'local.repos', roomId });
      try {
        localPath = await gitClone({ remoteUrl: repo.remoteUrl, branch: repo.baseBranch, name: repo.name });
      } catch (e) {
        // 다른 방에서 이미 받아 둔 폴더면 그대로 쓴다
        const dest = path.join(batonHome(), 'repos', safeDirName(repo.name));
        if (e.message !== 'DEST_EXISTS' || !(await checkRepo({ localPath: dest, remoteUrl: repo.remoteUrl })).ok) {
          cloning.delete(key);
          toRenderer('rooms:event', { type: 'local.repos', roomId });
          throw e;
        }
        localPath = dest;
      }
      cloning.delete(key);
      ctx.config = { ...ctx.config, repoIndex: { scannedAt: ctx.config.repoIndex?.scannedAt ?? 0, repos: [...(ctx.config.repoIndex?.repos ?? []), { path: localPath, name: repo.name, remoteUrl: repo.remoteUrl }] } };
    }
    linkLocal(roomId, repo.id, localPath);
    sendMemberStatus(roomId);
    toRenderer('rooms:event', { type: 'local.repos', roomId });
    return localPath;
  }

  // 연결 안 됐고 내 PC 레포 목록에도 없는 방 레포는 백그라운드로 받는다(rescanIfMissing 과 같은 조건)
  function cloneMissing(roomId, state) {
    if (process.env.BATON_SCREENSHOT || process.env.BATON_NO_BACKGROUND) return;
    for (const repo of state.repos) {
      const key = `${roomId}:${repo.id}:${repo.remoteUrl}`;
      if (ctx.config.rooms[roomId]?.repos?.[repo.id] || matchRepo(ctx.config.repoIndex, repo.remoteUrl) || cloneFailed.has(key) || cloneQueued.has(key)) continue;
      cloneQueued.add(key);
      cloneChain = cloneChain.then(async () => {
        await scanning?.catch(() => {}); // 레포 찾기가 끝나면 이미 있는 레포가 연결될 수 있다
        if (ctx.config.rooms[roomId]?.repos?.[repo.id]) return;
        try { await cloneSource(roomId, repo); } catch (e) { cloneFailed.add(key); console.error(`레포 받기 실패: ${repo.name}`, e); }
      }).finally(() => cloneQueued.delete(key));
    }
  }

  async function claudeLoggedIn() {
    if (Date.now() - ctx.claudeCache.at > 60000) ctx.claudeCache = { at: Date.now(), ok: !!(await claudeAuthStatus().catch(() => null))?.loggedIn };
    return ctx.claudeCache.ok;
  }

  // 내 연결 요약(레포 이름·함께 읽는 폴더 마지막 이름·Claude 로그인)을 서버에 알린다. 전체 경로는 보내지 않는다
  async function sendMemberStatus(roomId) {
    const state = roomCache.get(roomId);
    if (!state || !ctx.client) return;
    const room = ctx.config.rooms[roomId] ?? {};
    const status = {
      repos: state.repos.filter((r) => room.repos?.[r.id]).map((r) => r.name),
      readDirs: (room.readDirs ?? []).map((d) => path.basename(d)),
      claude: await claudeLoggedIn(),
    };
    ctx.client.request(MSG.MEMBER_STATUS, { roomId, status }).catch(() => {});
  }

  let scanning = null;
  function rescan() {
    scanning ??= (async () => {
      const repos = await scanRepos({});
      updateConfig((c) => ({ ...c, repoIndex: { scannedAt: Date.now(), repos } }));
      for (const [roomId, state] of roomCache) {
        if (autoLink(roomId, state)) toRenderer('rooms:event', { type: 'local.repos', roomId });
        sendMemberStatus(roomId);
      }
      return ctx.config.repoIndex;
    })().finally(() => { scanning = null; });
    return scanning;
  }

  // 연결 안 된 방 레포가 있으면 홈 아래를 다시 찾는다(앱을 켠 뒤 clone 하거나 옮긴 레포). 1분에 한 번까지
  function rescanIfMissing() {
    if (process.env.BATON_SCREENSHOT || process.env.BATON_NO_BACKGROUND || scanning || Date.now() - (ctx.config.repoIndex?.scannedAt ?? 0) < 60000) return;
    const missing = [...roomCache].some(([roomId, st]) => st.repos.some((r) => !ctx.config.rooms[roomId]?.repos?.[r.id]));
    if (missing) rescan().catch((e) => console.error('레포 찾기 실패', e));
  }

  // 레포 카드가 쓰는 값만: 원본 연결(localPath·block), 사본 존재, 받는 중
  async function checkRepos({ roomId }) {
    let state = roomCache.get(roomId);
    if (!state) {
      state = await fetchState(roomId);
      roomCache.set(roomId, state);
    }
    const res = await preflight(state.repos, ctx.config.rooms[roomId]?.repos ?? {});
    const results = res.results.map((r) => {
      const wt = worktreePath(roomId, state.repos.find((x) => x.id === r.repoId));
      return {
        repoId: r.repoId, localPath: r.localPath, worktreePath: wt, worktreeExists: fs.existsSync(wt),
        ...(r.block && { block: r.block }), ...((cloning.has(`${roomId}:${r.repoId}`) || preparing.has(`${roomId}:${r.repoId}`)) && { cloning: true }),
      };
    });
    return { results };
  }

  // 방 레포들의 작업 폴더를 지운다. 안 올린 변경이 있어 남긴 것만 목록으로 돌려준다
  async function cleanWorktrees(roomId, repos) {
    const kept = [];
    for (const repo of repos) {
      const wt = worktreePath(roomId, repo);
      const sourcePath = ctx.config.rooms[roomId]?.repos?.[repo.id];
      try {
        if (!sourcePath && fs.existsSync(wt)) throw new Error('NO_SOURCE');
        const r = await removeWorktree({ sourcePath, worktreePath: wt, branch: repo.baseBranch });
        if (!r.removed) kept.push({ repoId: repo.id, name: repo.name, path: wt, reason: r.reason });
      } catch (e) {
        kept.push({ repoId: repo.id, name: repo.name, path: wt, reason: e.message === 'NO_SOURCE' ? e.message : 'FAILED' });
      }
    }
    return kept;
  }

  // 나가거나 지운 방의 작업 폴더는 뒤에서 지운다(큰 레포는 오래 걸려 화면이 기다리지 않게). 남겨 둔 것만 알린다
  function cleanInBackground(roomId, repos) {
    cleanWorktrees(roomId, repos)
      .then((kept) => { if (kept.length) toRenderer('rooms:event', { type: 'local.worktreesKept', roomId, kept }); })
      .catch((e) => console.error('작업 폴더 정리 실패', e));
  }

  return {
    linkLocal, autoLink, setApplied, onRoomState, waitCopies, flushAfterRun, syncCopy, onCodeChanged, removeCopy,
    cloneSource, sendMemberStatus, rescan, rescanIfMissing, checkRepos, cleanInBackground,
  };
}

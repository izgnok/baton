import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { MSG } from '@baton/shared/protocol.js';
import { userByToken } from './auth.js';
import * as R from './rooms.js';
import { createQueue } from './queue.js';
import { contextFromTail } from './context.js';

const CODE = /^[A-Z][A-Z0-9_]*$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = () => new Error('INVALID_INPUT');
const CONTROL_TIMEOUT_MS = 15000;
const PING_INTERVAL_MS = 30000;
const AUTH_TIMEOUT_MS = 10000; // 연결 뒤 이 시간 안에 AUTH 가 없으면 끊는다
const MAX_PREAUTH_BYTES = 8 * 1024; // 인증 전에는 이보다 큰 메시지를 파싱하지 않고 끊는다
// 인증 전 소켓으로 받은 바이트 상한. 메시지 크기 검사는 다 받은 뒤라 큰 메시지를 메모리에 모으는 것까지는 못 막으므로 받는 중에 끊는다(1009 대신 바로 끊김)
const MAX_PREAUTH_SOCKET_BYTES = 64 * 1024;
const APPROVAL_STATES = new Set(['pending', 'resolved']);
const MAX_TOOL_NAME = 200;

// 정수 입력만 받는다
function int(v) {
  const n = Number(v);
  if (!Number.isInteger(n)) throw bad();
  return n;
}

// 이름 목록: 문자열만, 최대 20개·각 100자로 자른다
function names(v) {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw bad();
  return v.slice(0, 20).map((x) => x.slice(0, 100));
}

/**
 * 웹소켓 연결과 메시지 라우팅. 대기열도 여기서 만든다
 * @param {import('node:http').Server} server
 * @param {{db: import('node:sqlite').DatabaseSync, files: ReturnType<typeof import('./files.js').createFileStore>,
 *   controlTimeoutMs?: number, pingIntervalMs?: number, authTimeoutMs?: number}} deps
 */
export function attachWs(server, { db, files, controlTimeoutMs = CONTROL_TIMEOUT_MS, pingIntervalMs = PING_INTERVAL_MS, authTimeoutMs = AUTH_TIMEOUT_MS }) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 50 * 1024 * 1024 });
  wss.on('error', (e) => console.error('ws 서버 오류', e)); // 핸들러가 없으면 http 서버 오류가 프로세스를 죽인다
  const runConns = new Map(); // requestId → 그 요청의 RUN_START 를 받은 연결. 제어·끼워 넣기는 이 연결에만 보낸다
  const conns = new Map(); // userId → ws[] (인증 순서)
  const memberStatus = new Map(); // roomId → Map<userId, 연결 요약> (메모리에만 둔다)

  const sendWs = (ws, payload) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
  };
  const sendUser = (userId, payload) => (conns.get(userId) ?? []).forEach((ws) => sendWs(ws, payload));
  // 요청한 연결(except)을 뺀, 같은 사람의 다른 연결에만 보낸다
  const sendUserExcept = (userId, except, payload) => (conns.get(userId) ?? []).forEach((ws) => ws !== except && sendWs(ws, payload));
  const memberIds = (roomId) => db.prepare('SELECT user_id FROM room_members WHERE room_id = ?')
    .all(roomId).map((r) => r.user_id);
  const broadcast = (roomId, payload) => memberIds(roomId).forEach((u) => sendUser(u, payload));
  // 공개 방 목록이 바뀐 순간: 연결된 모두가 목록을 다시 불러온다
  const roomsChanged = () => conns.forEach((list) => list.forEach((ws) => sendWs(ws, { type: MSG.ROOMS_CHANGED })));
  // 배치를 바꾼 사람의 다른 연결이 목록을 다시 읽게 한다. 결과(value)는 그대로 돌려준다
  const placesChanged = (userId, ws, value) => {
    sendUserExcept(userId, ws, { type: MSG.PLACES_CHANGED });
    return value;
  };
  const isPublic = (roomId) => db.prepare('SELECT is_public FROM rooms WHERE id = ?').get(roomId)?.is_public !== 0;

  const queue = createQueue(db, {
    isOnline: (u) => (conns.get(u)?.length ?? 0) > 0,
    dispatch: (u, runStart) => {
      const ws = conns.get(u)?.at(-1);
      if (!ws) return;
      runConns.set(runStart.requestId, ws);
      sendWs(ws, { type: MSG.RUN_START, runStart });
    },
    dispatchCancel: (u, requestId) => sendUser(u, { type: MSG.RUN_CANCEL, requestId }),
    // 그 요청을 받은 연결이 끊겼으면 보내지 않는다(끼워 넣기는 시간 초과로 대기로 돌아간다)
    dispatchInject: (u, inject) => {
      const ws = runConns.get(inject.requestId);
      if (ws && conns.get(u)?.includes(ws)) sendWs(ws, { type: MSG.RUN_INJECT, ...inject });
    },
    broadcast,
  });

  // 실행 중인 요청자 맥에 제어 요청을 보내고 결과를 기다린다
  const controls = new Map(); // controlId → {userId, resolve, reject, timer}
  function control(userId, requestId, subtype, taskId) {
    const ws = runConns.get(requestId);
    if (!ws || ws.readyState !== ws.OPEN || !conns.get(userId)?.includes(ws)) return Promise.reject(new Error('NOT_RUNNING'));
    return new Promise((resolve, reject) => {
      const controlId = randomUUID();
      const timer = setTimeout(() => {
        controls.delete(controlId);
        reject(new Error('TIMEOUT'));
      }, controlTimeoutMs);
      timer.unref?.();
      controls.set(controlId, { userId, resolve, reject, timer });
      sendWs(ws, { type: MSG.RUN_CONTROL, controlId, requestId, subtype, taskId });
    });
  }

  // task.stop·task.output 공통: 입력 검사 → 멤버·권한 확인 → 실행 중 요청자 맥에 전달
  function taskControl(u, m, subtype, { ownerOk }) {
    const requestId = int(m.requestId);
    if (typeof m.taskId !== 'string' || m.taskId.length < 1 || m.taskId.length > 100) throw bad();
    const req = db.prepare("SELECT * FROM messages WHERE id = ? AND kind = 'claude_request'").get(requestId);
    if (!req) throw new Error('NOT_FOUND');
    if (!R.isMember(db, u, req.room_id)) throw new Error('FORBIDDEN');
    if (ownerOk && req.user_id !== u && db.prepare('SELECT owner_id FROM rooms WHERE id = ?').get(req.room_id).owner_id !== u) {
      throw new Error('FORBIDDEN');
    }
    if (req.status !== 'running') throw new Error('NOT_RUNNING');
    return control(req.user_id, requestId, subtype, m.taskId);
  }

  // 방 컨텍스트 크기(대화 원본 마지막 답 기준). 대화 원본을 쓸 때만 다시 계산한다
  const contexts = new Map(); // roomId → {tokens, model}|null
  const contextOf = (roomId) => {
    if (!contexts.has(roomId)) contexts.set(roomId, contextFromTail((n) => files.readTranscriptTail(roomId, n)));
    return contexts.get(roomId);
  };
  const stateOf = (userId, roomId) => ({ ...R.getRoomState(db, userId, roomId), context: contextOf(roomId) });

  function broadcastState(roomId) {
    const [first] = memberIds(roomId);
    if (first !== undefined) broadcast(roomId, { type: MSG.ROOM_STATE, state: stateOf(first, roomId) });
  }

  // 요청을 보낸 사람 본인이고 아직 방 멤버일 때만 실행 결과를 올릴 수 있다. 요청의 방 id 를 돌려준다
  function ownRequest(userId, m) {
    const requestId = Number(m.requestId);
    if (queue.requesterOf(requestId) !== userId) throw new Error('FORBIDDEN');
    const { room_id: roomId } = db.prepare('SELECT room_id FROM messages WHERE id = ?').get(requestId);
    if (!R.isMember(db, userId, roomId)) throw new Error('FORBIDDEN');
    return { requestId, roomId };
  }

  // 요청자 본인이면서 아직 실행 중인 요청이어야 방 설정을 바꿀 수 있다
  const ownRunningRequest = (userId, m) => R.ownRunningRequest(db, userId, m.requestId);

  // 레포의 코드 상태(체인)가 비워졌다: 조각 파일을 지우고 방 멤버에게 알린다
  function codeCleared(roomId, repoId, userId) {
    files.removeParts(roomId, repoId);
    broadcast(roomId, { type: MSG.CODE_CHANGED, roomId, repoId, userId });
  }

  // RUN_FINISH 입력 검사: 아무것도 옮기거나 지우지 않는다. 어기면 예외
  function checkFinish(roomId, m) {
    const changes = m.sharedChanges;
    const hasText = typeof m.transcript === 'string';
    const hasId = m.transcriptUploadId !== undefined && m.transcriptUploadId !== null;
    // 세션 ID 는 다른 멤버 맥의 파일 이름이 되므로 UUID 만 받는다
    if ((m.sessionId != null && !SESSION_ID.test(String(m.sessionId)))
      || hasText === hasId // transcript(문자열) 와 transcriptUploadId 중 정확히 하나
      || (hasId && (typeof m.transcriptUploadId !== 'string' || !files.hasTranscriptUpload(roomId, m.transcriptUploadId)))
      || !Array.isArray(changes)
      || !changes.every((c) => c && typeof c.path === 'string'
        && (c.contentBase64 === null || typeof c.contentBase64 === 'string'))) throw bad();
    files.checkShared(roomId, changes);
    return { changes, codeStates: R.checkCodeStates(files, roomId, m.codeStates ?? []), promoted: R.checkPromoted(m.promotedRepoIds ?? []) };
  }

  const handlers = {
    [MSG.ROOM_LIST]: (u) => ({ rooms: R.listRooms(db, u), publicRooms: R.listPublicRooms(db, u), categories: R.listCategories(db, u) }),
    [MSG.CATEGORY_CREATE]: (u, m, ws) => placesChanged(u, ws, R.createCategory(db, u, { name: m.name })),
    [MSG.CATEGORY_UPDATE]: (u, m, ws) => placesChanged(u, ws, R.updateCategory(db, u, int(m.categoryId), {
      name: m.name, collapsed: m.collapsed, position: m.position === undefined ? undefined : Number(m.position),
    })),
    [MSG.CATEGORY_DELETE]: (u, m, ws) => {
      R.deleteCategory(db, u, int(m.categoryId));
      placesChanged(u, ws);
    },
    [MSG.ROOM_PLACE]: (u, m, ws) => {
      R.placeRoom(db, u, int(m.roomId), {
        pinned: m.pinned, categoryId: m.categoryId === null ? null : int(m.categoryId), position: Number(m.position),
      });
      placesChanged(u, ws);
    },
    [MSG.ROOM_CREATE]: (u, m) => {
      const room = R.createRoom(db, u, { name: m.name });
      roomsChanged();
      return room;
    },
    [MSG.ROOM_JOIN]: (u, m) => {
      const room = R.joinRoom(db, u, { inviteCode: m.inviteCode });
      broadcastState(room.id);
      if (room.isPublic) roomsChanged(); // 멤버 수가 바뀐다
      return room;
    },
    [MSG.ROOM_JOIN_PUBLIC]: (u, m) => {
      const room = R.joinPublicRoom(db, u, Number(m.roomId));
      broadcastState(room.id);
      roomsChanged();
      return room;
    },
    [MSG.ROOM_FORK]: async (u, m) => {
      const from = Number(m.roomId);
      const room = await R.forkRoom(db, u, from, {
        name: m.name,
        copyFiles: async (id, repoMap) => {
          await files.copyRoom(from, id);
          for (const [oldRepo, newRepo] of repoMap) {
            files.removeParts(id, newRepo); // 다시 복사할 때 그 사이 원래 방에서 지워진 조각이 남지 않게
            await files.copyParts(from, oldRepo, id, newRepo);
          }
        },
        removeFiles: (id) => files.removeRoom(id), // 실패하면 반쯤 복사된 폴더를 남기지 않는다
      });
      roomsChanged();
      return room;
    },
    [MSG.ROOM_OPEN]: (u, m) => {
      const roomId = Number(m.roomId);
      return {
        state: stateOf(u, roomId),
        ...queue.pageMessages(u, roomId),
        memberStatus: Object.fromEntries(memberStatus.get(roomId) ?? []),
      };
    },
    // 상태만(메시지 본문 없이)
    [MSG.ROOM_STATE_GET]: (u, m) => ({ state: stateOf(u, Number(m.roomId)) }),
    [MSG.ROOM_HISTORY]: (u, m) => {
      const beforeId = Number(m.beforeId);
      const limit = m.limit === undefined ? 500 : Number(m.limit);
      if (!Number.isInteger(beforeId) || beforeId < 1 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw bad();
      return queue.pageMessages(u, Number(m.roomId), { limit, beforeId });
    },
    [MSG.ROOM_LEAVE]: (u, m) => {
      const roomId = Number(m.roomId);
      R.leaveRoom(db, u, roomId);
      memberStatus.get(roomId)?.delete(u);
      queue.onLeave(u, roomId);
      broadcastState(roomId);
      if (isPublic(roomId)) roomsChanged();
    },
    [MSG.ROOM_RENAME]: (u, m) => {
      const room = R.renameRoom(db, u, Number(m.roomId), { name: m.name });
      broadcastState(room.id);
      if (room.isPublic) roomsChanged();
      return room;
    },
    [MSG.ROOM_SETTINGS]: (u, m) => {
      const before = isPublic(Number(m.roomId));
      const room = R.setRoomSettings(db, u, Number(m.roomId), m);
      broadcastState(room.id);
      if (room.isPublic !== before) roomsChanged();
      return room;
    },
    [MSG.INVITE_REGENERATE]: (u, m) => {
      const room = R.regenerateInvite(db, u, Number(m.roomId));
      broadcastState(room.id);
      return room;
    },
    [MSG.ROOM_DELETE]: async (u, m) => {
      const roomId = Number(m.roomId);
      const members = memberIds(roomId);
      const wasPublic = isPublic(roomId);
      await R.deleteRoom(db, u, roomId, {
        // 방이 안 보이게 된 직후 멤버에게 알린다(메시지·폴더 삭제는 이어서 나눠 한다)
        afterHidden: () => {
          memberStatus.delete(roomId);
          contexts.delete(roomId);
          members.forEach((id) => sendUser(id, { type: MSG.ROOM_DELETE, roomId }));
          if (wasPublic) roomsChanged();
        },
      });
      await files.removeRoom(roomId);
    },
    // 실행 중 Claude 의 방 도구. 멤버 누구든 그 요청의 요청자면 된다(방은 그 요청의 방)
    [MSG.ROOM_REPO_SET]: (u, m) => {
      const { roomId } = ownRunningRequest(u, m);
      const { repo, codeCleared: cleared } = R.setRepo(db, roomId, m);
      if (cleared) codeCleared(roomId, repo.id, u);
      broadcastState(roomId);
      return repo;
    },
    [MSG.ROOM_REPO_REMOVE]: (u, m) => {
      const { roomId } = ownRunningRequest(u, m);
      R.removeRoomRepo(db, roomId, m.repoId);
      files.removeParts(roomId, Number(m.repoId));
      broadcastState(roomId);
    },
    [MSG.CHAT_SEND]: (u, m) => queue.postMessage(u, Number(m.roomId), m.text),
    [MSG.REQUEST_RETRY]: (u, m) => queue.retry(u, Number(m.requestId)),
    [MSG.REQUEST_CANCEL]: (u, m) => queue.cancel(u, Number(m.requestId)),
    [MSG.REQUEST_INJECT]: (u, m) => queue.inject(u, Number(m.requestId)),
    [MSG.TASK_STOP]: (u, m) => taskControl(u, m, 'stop_task', { ownerOk: true }),
    [MSG.TASK_OUTPUT]: (u, m) => taskControl(u, m, 'get_task_output', { ownerOk: false }),
    // 기다리는 제어 요청의 요청자 연결에서 온 결과만 받는다. 이미 끝난(시간 초과) 것은 무시
    [MSG.RUN_CONTROL_RESULT]: (u, m) => {
      const c = controls.get(m.controlId);
      if (!c) return;
      if (c.userId !== u) throw new Error('FORBIDDEN');
      controls.delete(m.controlId);
      clearTimeout(c.timer);
      if (m.ok === true) c.resolve(m.response ?? null);
      else c.reject(new Error(typeof m.error === 'string' && CODE.test(m.error) ? m.error : 'CONTROL_FAILED'));
    },
    [MSG.SHARED_PUT]: (u, m) => {
      const roomId = Number(m.roomId);
      if (!R.isMember(db, u, roomId)) throw new Error('FORBIDDEN');
      const ch = m.changes;
      if (!Array.isArray(ch) || !ch.length || !ch.every((c) => c && typeof c.path === 'string'
        && (c.baseSha === null || typeof c.baseSha === 'string')
        && (c.contentBase64 === null || typeof c.contentBase64 === 'string'))) throw bad();
      const r = files.putShared(roomId, ch);
      if (r.applied.length) broadcast(roomId, { type: MSG.SHARED_CHANGED, roomId, userId: u });
      return r;
    },
    [MSG.MEMBER_STATUS]: (u, m) => {
      const roomId = Number(m.roomId);
      if (!R.isMember(db, u, roomId)) throw new Error('FORBIDDEN');
      const s = m.status;
      if (!s || typeof s !== 'object' || typeof s.claude !== 'boolean') throw bad();
      const status = { repos: names(s.repos), readDirs: names(s.readDirs), claude: s.claude };
      if (!memberStatus.has(roomId)) memberStatus.set(roomId, new Map());
      memberStatus.get(roomId).set(u, status);
      broadcast(roomId, { type: MSG.MEMBER_STATUS, roomId, userId: u, status });
    },
    [MSG.RUN_EVENT]: (u, m) => {
      const { requestId } = ownRequest(u, m);
      // 답 끝남 표시는 상태 칸에만 기록하고 이벤트로는 저장·중계하지 않는다
      if (m.event?.type === 'rooms_answer_done') queue.answered(requestId);
      else queue.appendEvent(requestId, m.event);
    },
    [MSG.RUN_HEARTBEAT]: (u, m) => ({ running: queue.heartbeat(ownRequest(u, m).requestId) }),
    [MSG.RUN_INJECTED]: (u, m) => {
      queue.injected(ownRequest(u, m).requestId, Number(m.injectId), m.ok === true);
    },
    [MSG.RUN_FAIL]: (u, m) => {
      queue.fail(ownRequest(u, m).requestId, String(m.reason ?? 'FAILED'));
    },
    [MSG.RUN_APPROVAL]: (u, m) => {
      const { requestId, roomId } = ownRunningRequest(u, m); // 실행 중인 요청의 승인 대기만 방에 알린다
      const toolName = m.toolName ?? '';
      if (!APPROVAL_STATES.has(m.state) || typeof toolName !== 'string' || toolName.length > MAX_TOOL_NAME) throw bad();
      const { name } = db.prepare('SELECT name FROM users WHERE id = ?').get(u);
      broadcast(roomId, {
        type: MSG.RUN_APPROVAL, roomId, requestId, state: m.state, toolName, userName: name,
      });
    },
    [MSG.RUN_FINISH]: (u, m) => {
      const { requestId, roomId } = ownRequest(u, m);
      let checked;
      try {
        checked = checkFinish(roomId, m);
      } catch (e) { // 검사에서 막히면 running 으로 남겨 두지 않고 그 사유로 실패시킨다
        queue.fail(requestId, CODE.test(e.message) ? e.message : 'INTERNAL');
        throw e;
      }
      const { changes, codeStates, promoted } = checked;
      let promotedIds;
      let code;
      const r = queue.finish(requestId, {
        transcriptVersion: m.transcriptVersion,
        sessionId: m.sessionId,
        // 트랜잭션 안에서는 DB 만 바꾼다(체인을 지우는 단계가 먼저라 codeStates 의 기준 브랜치 비교는 그 뒤 값으로)
        apply: () => {
          promotedIds = R.applyPromotions(db, roomId, promoted);
          code = R.applyCodeStates(db, files, roomId, u, codeStates);
        },
        placeTranscript: () => { // 대화 원본은 COMMIT 직전 마지막에 놓는다
          if (typeof m.transcript === 'string') files.writeTranscript(roomId, m.transcript);
          else files.adoptTranscript(roomId, m.transcriptUploadId);
          contexts.delete(roomId);
        },
        // COMMIT 뒤: 파일 삭제·옮기기와 알림
        afterCommit: () => {
          promotedIds.forEach((repoId) => codeCleared(roomId, repoId, u));
          R.runFileOps(files, roomId, code.ops);
          files.applyShared(roomId, changes);
          broadcastState(roomId); // 바뀐 컨텍스트 크기를 모두에게
          if (changes.length) broadcast(roomId, { type: MSG.SHARED_CHANGED, roomId, userId: u });
          for (const repoId of code.changed) broadcast(roomId, { type: MSG.CODE_CHANGED, roomId, repoId, userId: u });
        },
      });
      return { ...r, skippedRepoIds: code.skipped };
    },
  };

  // 반쯤 끊긴 소켓을 걸러낸다: ping 에 pong 이 없으면 끊는다
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
    for (const id of runConns.keys()) if (!db.prepare("SELECT 1 FROM messages WHERE id = ? AND status = 'running'").get(id)) runConns.delete(id);
  }, pingIntervalMs);
  pinger.unref();

  wss.on('connection', (ws, req) => {
    ws.userId = null;
    ws.isAlive = true;
    let preauthBytes = 0;
    const countPreauth = (d) => { if ((preauthBytes += d.length) > MAX_PREAUTH_SOCKET_BYTES) ws.terminate(); };
    req.socket.on('data', countPreauth);
    // 인증하지 않고 붙어만 있는 연결을 끊는다(ping/pong 만으로는 계속 유지된다)
    const authTimer = setTimeout(() => ws.userId === null && ws.terminate(), authTimeoutMs);
    authTimer.unref?.();
    ws.on('close', () => clearTimeout(authTimer));
    ws.on('pong', () => { ws.isAlive = true; });
    // 잘못된 프레임(UTF-8 오류·크기 초과 등)이 오면 ws 가 error 를 낸다. 핸들러가 없으면 프로세스가 죽는다
    ws.on('error', (e) => {
      console.error('ws 연결 오류', e.message);
      ws.terminate();
    });
    ws.on('message', (raw) => {
      let m;
      if (ws.userId === null && raw.length > MAX_PREAUTH_BYTES) return ws.close(1009, 'TOO_BIG'); // 인증 전 큰 메시지는 파싱하지 않는다
      try {
        m = JSON.parse(raw.toString());
        if (!m || typeof m.type !== 'string') throw bad();
      } catch {
        return sendWs(ws, { type: 'reply', replyTo: null, ok: false, error: 'INVALID_INPUT' });
      }
      const reply = (ok, rest) => sendWs(ws, { type: 'reply', replyTo: m.id, ok, ...rest });
      if (ws.userId === null) {
        const user = m.type === MSG.AUTH && userByToken(db, m.token);
        if (!user) {
          reply(false, { error: 'UNAUTHENTICATED' });
          return ws.close();
        }
        ws.userId = user.id;
        req.socket.off('data', countPreauth);
        conns.set(user.id, [...(conns.get(user.id) ?? []), ws]);
        return reply(true, { data: { user } });
      }
      const fail = (e) => {
        let error = e.message;
        if (!CODE.test(error)) {
          console.error(e);
          error = 'INTERNAL';
        }
        reply(false, { error });
      };
      try {
        const handler = handlers[m.type];
        if (!handler) throw bad();
        const r = handler(ws.userId, m, ws);
        // 처리기가 Promise 를 돌려주면 끝난 뒤에 답한다(동기 처리기는 그대로 바로 답한다)
        if (typeof r?.then === 'function') r.then((data) => reply(true, { data: data ?? null }), fail);
        else reply(true, { data: r ?? null });
      } catch (e) {
        fail(e);
      }
    });
    ws.on('close', () => {
      if (ws.userId === null) return;
      const rest = (conns.get(ws.userId) ?? []).filter((c) => c !== ws);
      if (rest.length) conns.set(ws.userId, rest);
      else conns.delete(ws.userId);
      for (const [id, c] of runConns) if (c === ws) runConns.delete(id);
    });
  });

  return {
    queue,
    /** 공유 파일이 바뀌었다고 방 멤버에게 알린다(HTTP 업로드가 부른다) */
    sharedChanged: (roomId, userId) => broadcast(roomId, { type: MSG.SHARED_CHANGED, roomId, userId }),
    close: () => {
      clearInterval(pinger);
      for (const c of controls.values()) clearTimeout(c.timer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

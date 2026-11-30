import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { MSG } from '@baton/shared/protocol.js';
import { userByToken } from './auth.js';
import * as R from './rooms.js';
import { createQueue } from './queue.js';
import { contextFromTranscript } from './context.js';

const CODE = /^[A-Z][A-Z0-9_]*$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = () => new Error('INVALID_INPUT');
const CONTROL_TIMEOUT_MS = 15000;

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
 * @param {{db: import('node:sqlite').DatabaseSync, files: ReturnType<typeof import('./files.js').createFileStore>, controlTimeoutMs?: number}} deps
 */
export function attachWs(server, { db, files, controlTimeoutMs = CONTROL_TIMEOUT_MS }) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 50 * 1024 * 1024 });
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
      const list = conns.get(u);
      if (list?.length) sendWs(list[list.length - 1], { type: MSG.RUN_START, runStart });
    },
    dispatchCancel: (u, requestId) => sendUser(u, { type: MSG.RUN_CANCEL, requestId }),
    dispatchInject: (u, inject) => sendUser(u, { type: MSG.RUN_INJECT, ...inject }),
    broadcast,
  });

  // 실행 중인 요청자 맥에 제어 요청을 보내고 결과를 기다린다
  const controls = new Map(); // controlId → {userId, resolve, reject, timer}
  function control(userId, requestId, subtype, taskId) {
    if (!conns.get(userId)?.length) return Promise.reject(new Error('NOT_RUNNING'));
    return new Promise((resolve, reject) => {
      const controlId = randomUUID();
      const timer = setTimeout(() => {
        controls.delete(controlId);
        reject(new Error('TIMEOUT'));
      }, controlTimeoutMs);
      timer.unref?.();
      controls.set(controlId, { userId, resolve, reject, timer });
      sendUser(userId, { type: MSG.RUN_CONTROL, controlId, requestId, subtype, taskId });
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
    if (!contexts.has(roomId)) contexts.set(roomId, contextFromTranscript(files.readTranscript(roomId)));
    return contexts.get(roomId);
  };
  const stateOf = (userId, roomId) => ({ ...R.getRoomState(db, userId, roomId), context: contextOf(roomId) });

  function broadcastState(roomId) {
    const [first] = memberIds(roomId);
    if (first !== undefined) broadcast(roomId, { type: MSG.ROOM_STATE, state: stateOf(first, roomId) });
  }

  // 요청을 보낸 사람 본인만 실행 결과를 올릴 수 있다. 요청의 방 id 를 돌려준다
  function ownRequest(userId, m) {
    const requestId = Number(m.requestId);
    if (queue.requesterOf(requestId) !== userId) throw new Error('FORBIDDEN');
    const { room_id: roomId } = db.prepare('SELECT room_id FROM messages WHERE id = ?').get(requestId);
    return { requestId, roomId };
  }

  // 요청자 본인이면서 아직 실행 중인 요청이어야 방 설정을 바꿀 수 있다
  const ownRunningRequest = (userId, m) => R.ownRunningRequest(db, userId, m.requestId);

  // 레포의 코드 상태(체인)가 비워졌다: 조각 파일을 지우고 방 멤버에게 알린다
  function codeCleared(roomId, repoId, userId) {
    files.removeParts(roomId, repoId);
    broadcast(roomId, { type: MSG.CODE_CHANGED, roomId, repoId, userId });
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
    [MSG.ROOM_FORK]: (u, m) => {
      const from = Number(m.roomId);
      const room = R.forkRoom(db, u, from, {
        name: m.name,
        copyFiles: (id, repoMap) => {
          try {
            files.copyRoom(from, id);
            for (const [oldRepo, newRepo] of repoMap) files.copyParts(from, oldRepo, id, newRepo);
          } catch (e) { files.removeRoom(id); throw e; } // 반쯤 복사된 폴더를 남기지 않는다
        },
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
    [MSG.ROOM_DELETE]: (u, m) => {
      const roomId = Number(m.roomId);
      const members = memberIds(roomId);
      const wasPublic = isPublic(roomId);
      R.deleteRoom(db, u, roomId);
      memberStatus.delete(roomId);
      contexts.delete(roomId);
      files.removeRoom(roomId);
      members.forEach((id) => sendUser(id, { type: MSG.ROOM_DELETE, roomId }));
      if (wasPublic) roomsChanged();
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
    [MSG.RUN_HEARTBEAT]: (u, m) => {
      queue.heartbeat(ownRequest(u, m).requestId);
    },
    [MSG.RUN_INJECTED]: (u, m) => {
      queue.injected(ownRequest(u, m).requestId, Number(m.injectId), m.ok === true);
    },
    [MSG.RUN_FAIL]: (u, m) => {
      queue.fail(ownRequest(u, m).requestId, String(m.reason ?? 'FAILED'));
    },
    [MSG.RUN_APPROVAL]: (u, m) => {
      const { requestId, roomId } = ownRequest(u, m);
      const { name } = db.prepare('SELECT name FROM users WHERE id = ?').get(u);
      broadcast(roomId, {
        type: MSG.RUN_APPROVAL, roomId, requestId, state: m.state, toolName: m.toolName, userName: name,
      });
    },
    [MSG.RUN_FINISH]: (u, m) => {
      const { requestId, roomId } = ownRequest(u, m);
      const changes = m.sharedChanges;
      // 세션 ID 는 다른 멤버 맥의 파일 이름이 되므로 UUID 만 받는다
      if ((m.sessionId != null && !SESSION_ID.test(String(m.sessionId)))
        || typeof m.transcript !== 'string' || !Array.isArray(changes)
        || !changes.every((c) => c && typeof c.path === 'string'
          && (c.contentBase64 === null || typeof c.contentBase64 === 'string'))) throw bad();
      const codeStates = R.checkCodeStates(files, roomId, m.codeStates ?? []); // 파일을 옮기기 전에 검사한다
      const promoted = R.checkPromoted(m.promotedRepoIds ?? []);
      return queue.finish(requestId, {
        transcriptVersion: m.transcriptVersion,
        sessionId: m.sessionId,
        apply: () => {
          // 체인을 지우는 단계는 바로 파일도 지운다(뒤의 codeStates 가 새로 올린 조각을 지우지 않도록)
          R.applyPromotions(db, roomId, promoted).forEach((repoId) => codeCleared(roomId, repoId, u)); // codeStates 의 기준 브랜치 비교는 이 뒤 값으로
          const changed = R.applyCodeStates(db, files, roomId, u, codeStates);
          files.applyShared(roomId, changes);
          files.writeTranscript(roomId, m.transcript); // 대화 원본은 마지막에 쓴다
          contexts.delete(roomId);
          broadcastState(roomId); // 바뀐 컨텍스트 크기를 모두에게
          if (changes.length) broadcast(roomId, { type: MSG.SHARED_CHANGED, roomId, userId: u });
          for (const repoId of changed) broadcast(roomId, { type: MSG.CODE_CHANGED, roomId, repoId, userId: u });
        },
      });
    },
  };

  wss.on('connection', (ws) => {
    ws.userId = null;
    ws.on('message', (raw) => {
      let m;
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
    });
  });

  return {
    queue,
    /** 공유 파일이 바뀌었다고 방 멤버에게 알린다(HTTP 업로드가 부른다) */
    sharedChanged: (roomId, userId) => broadcast(roomId, { type: MSG.SHARED_CHANGED, roomId, userId }),
    close: () => {
      for (const c of controls.values()) clearTimeout(c.timer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

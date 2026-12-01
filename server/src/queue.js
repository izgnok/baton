import { MSG, parseClaudeMention } from '@baton/shared/protocol.js';
import { isMember } from './rooms.js';

const HEARTBEAT_TIMEOUT_MS = 30000;
const INJECT_TIMEOUT_MS = 15000;
const MAX_CHAT = 200000; // 채팅·요청 본문 상한(글자)

const SELECT_MSG = `SELECT m.*, u.name AS user_name FROM messages m
  LEFT JOIN users u ON u.id = m.user_id`;

const toMessage = (m) => ({
  id: m.id, roomId: m.room_id, userId: m.user_id, userName: m.user_name ?? null,
  kind: m.kind, body: m.body, status: m.status, requestId: m.request_id,
  error: m.error, createdAt: m.created_at, answeredAt: m.answered_at ?? null,
});

/**
 * 메시지 저장과 방별 @claude 대기열
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{now?: () => number, isOnline: (userId: number) => boolean,
 *   dispatch: (userId: number, runStart: object) => void,
 *   dispatchCancel?: (userId: number, requestId: number) => void,
 *   dispatchInject?: (userId: number, inject: {requestId: number, injectId: number, text: string}) => void,
 *   injectTimeoutMs?: number,
 *   broadcast: (roomId: number, payload: object) => void}} deps
 */
export function createQueue(db, {
  now = Date.now, isOnline, dispatch, dispatchCancel = () => {}, dispatchInject = () => {}, injectTimeoutMs = INJECT_TIMEOUT_MS, broadcast,
}) {
  const beats = new Map(); // requestId → 마지막 신호 시각
  const injectTimers = new Map(); // 끼워 넣는 중인 요청 id → 답이 안 올 때 되돌리는 타이머

  const getMessage = (id) => {
    const m = db.prepare(`${SELECT_MSG} WHERE m.id = ?`).get(id);
    return m && toMessage(m);
  };

  function announce(id, type) {
    const message = getMessage(id);
    broadcast(message.roomId, { type, message });
  }

  function setStatus(id, status, error = null) {
    db.prepare('UPDATE messages SET status = ?, error = ? WHERE id = ?').run(status, error, id);
    if (status !== 'running') beats.delete(id);
    announce(id, MSG.MESSAGE_UPDATE);
  }

  function runStart(req) {
    const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(req.room_id);
    const requester = db.prepare('SELECT name FROM users WHERE id = ?').get(req.user_id);
    const { last } = db.prepare(
      `SELECT COALESCE(MAX(id), 0) AS last FROM messages
       WHERE room_id = ? AND kind = 'claude_request' AND status = 'done' AND id < ?`,
    ).get(req.room_id, req.id);
    const chatsSince = db.prepare(
      `SELECT u.name AS name, m.body AS body FROM messages m JOIN users u ON u.id = m.user_id
       WHERE m.room_id = ? AND m.kind = 'chat' AND m.id > ? AND m.id < ? ORDER BY m.id`,
    ).all(req.room_id, last, req.id).map((c) => ({ ...c }));
    return {
      requestId: req.id, roomId: req.room_id, sessionId: room.claude_session_id,
      transcriptVersion: room.transcript_version, fork: room.fork_pending === 1, requesterName: requester.name,
      body: req.body, chatsSince,
    };
  }

  function pump(roomId) {
    const running = db.prepare(
      "SELECT 1 FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status = 'running'",
    ).get(roomId);
    if (running) return;
    for (;;) {
      const next = db.prepare(
        `SELECT * FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status = 'queued'
         ORDER BY queued_at, id LIMIT 1`,
      ).get(roomId);
      if (!next) return;
      if (!isOnline(next.user_id)) {
        setStatus(next.id, 'held', 'OFFLINE');
        continue;
      }
      setStatus(next.id, 'running');
      beats.set(next.id, now());
      dispatch(next.user_id, runStart(next));
      return;
    }
  }

  function runningRequest(requestId) {
    const r = db.prepare(
      "SELECT * FROM messages WHERE id = ? AND kind = 'claude_request' AND status = 'running'",
    ).get(requestId);
    if (!r) throw new Error('NOT_RUNNING');
    return r;
  }

  // 끼워 넣기를 못 한 요청을 대기로 되돌린다(queued_at 은 그대로라 순서가 유지된다). 부모 요청 표시(request_id)도 지운다
  function backToQueue(id) {
    db.prepare('UPDATE messages SET request_id = NULL WHERE id = ?').run(id);
    setStatus(id, 'queued');
  }

  // 끼워 넣는 중이던 요청을 대기로 되돌린다. roomId 가 없으면 모든 방
  function revertInjecting(roomId) {
    const rows = roomId === undefined
      ? db.prepare("SELECT id FROM messages WHERE kind = 'claude_request' AND status = 'injecting'").all()
      : db.prepare("SELECT id FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status = 'injecting'").all(roomId);
    for (const r of rows) {
      clearTimeout(injectTimers.get(r.id));
      injectTimers.delete(r.id);
      backToQueue(r.id);
    }
  }

  // 요청 req 를 실행 중인 요청 running 의 입력으로 보낸다. 결과는 injected 로 돌아온다
  function injectInto(running, req) {
    const { name } = db.prepare('SELECT name FROM users WHERE id = ?').get(req.user_id);
    // 끼워 넣은 요청은 request_id 에 부모(실행 중 요청)를 적는다 — 화면이 부모 상태를 따라 보이고 한 답으로 묶는다
    db.prepare('UPDATE messages SET request_id = ? WHERE id = ?').run(running.id, req.id);
    setStatus(req.id, 'injecting'); // pump 가 다음 실행으로 집지 않게
    const timer = setTimeout(() => {
      injectTimers.delete(req.id);
      const cur = db.prepare('SELECT status FROM messages WHERE id = ?').get(req.id);
      if (cur?.status === 'injecting') backToQueue(req.id);
    }, injectTimeoutMs);
    timer.unref?.();
    injectTimers.set(req.id, timer);
    dispatchInject(running.user_id, { requestId: running.id, injectId: req.id, text: `[추가 - ${name}]\n${req.body}` });
  }

  function failAndPump(req, reason) {
    setStatus(req.id, 'failed', reason);
    revertInjecting(req.room_id);
    pump(req.room_id);
  }

  /**
   * 최근 limit 행(beforeId 가 있으면 그보다 오래된 것 중). 잘린 경계에서 Claude 요청이 반으로 나뉘지 않게,
   * 가장 오래된 쪽 이벤트의 요청 행까지 범위를 넓힌다(limit 을 조금 넘을 수 있다)
   * @returns {{messages: object[], hasMore: boolean}}
   */
  function pageMessages(userId, roomId, { limit = 500, beforeId = Number.MAX_SAFE_INTEGER } = {}) {
    if (!isMember(db, userId, roomId)) throw new Error('FORBIDDEN');
    const rows = db.prepare(`${SELECT_MSG} WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
      .all(roomId, beforeId, limit).reverse();
    let lo = rows.length ? rows[0].id : beforeId;
    const minReq = db.prepare(
      `SELECT MIN(request_id) AS r FROM messages
       WHERE room_id = ? AND kind = 'claude_event' AND id >= ? AND id < ?`,
    );
    // 재시도된 옛 요청이 끼어 있으면 그 요청까지 다시 넓힌다(드문 경우라 범위가 커져도 그대로 둔다)
    for (let r = minReq.get(roomId, lo, beforeId).r; r !== null && r < lo; r = minReq.get(roomId, lo, beforeId).r) {
      rows.unshift(...db.prepare(`${SELECT_MSG} WHERE m.room_id = ? AND m.id >= ? AND m.id < ? ORDER BY m.id`).all(roomId, r, lo));
      lo = r;
    }
    const hasMore = !!db.prepare('SELECT 1 FROM messages WHERE room_id = ? AND id < ? LIMIT 1').get(roomId, lo);
    return { messages: rows.map(toMessage), hasMore };
  }

  return {
    postMessage(userId, roomId, text) {
      if (!isMember(db, userId, roomId)) throw new Error('FORBIDDEN');
      text = String(text ?? '');
      if (text.length > MAX_CHAT) throw new Error('INVALID_INPUT');
      const { isClaude, body } = parseClaudeMention(text);
      let kind = 'chat';
      let status = null;
      let queuedAt = null;
      let saved = text;
      if (isClaude) {
        if (!body) throw new Error('EMPTY_REQUEST');
        kind = 'claude_request'; status = 'queued'; queuedAt = now(); saved = body;
      } else if (!text.trim()) {
        throw new Error('INVALID_INPUT');
      }
      const id = Number(db.prepare(
        `INSERT INTO messages (room_id, user_id, kind, body, status, queued_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(roomId, userId, kind, saved, status, queuedAt, now()).lastInsertRowid);
      announce(id, MSG.MESSAGE_NEW);
      // 답이 끝난 채 백그라운드만 도는 Claude 가 있으면 누구 요청이든 바로 넣는다('/' 명령은 대기)
      const answered = kind === 'claude_request' && !saved.trimStart().startsWith('/') && db.prepare(
        "SELECT * FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status = 'running' AND answered_at IS NOT NULL LIMIT 1",
      ).get(roomId);
      if (answered) injectInto(answered, db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
      else pump(roomId);
      return getMessage(id);
    },

    /** 요청을 보낸 사람. 없으면 null */
    requesterOf(requestId) {
      const r = db.prepare("SELECT user_id FROM messages WHERE id = ? AND kind = 'claude_request'").get(requestId);
      return r ? r.user_id : null;
    },

    /** 신호를 기록한다. 그 요청이 아직 running 이면 true */
    heartbeat(requestId) {
      const r = db.prepare("SELECT 1 FROM messages WHERE id = ? AND status = 'running'").get(requestId);
      if (r) beats.set(requestId, now());
      return !!r;
    },

    tick() {
      const rows = db.prepare(
        "SELECT * FROM messages WHERE kind = 'claude_request' AND status = 'running'",
      ).all();
      for (const r of rows) {
        const beat = beats.get(r.id);
        if (beat === undefined) beats.set(r.id, now());
        else if (now() - beat > HEARTBEAT_TIMEOUT_MS) failAndPump(r, 'TIMEOUT');
      }
    },

    appendEvent(requestId, event) {
      const req = runningRequest(requestId);
      const id = Number(db.prepare(
        `INSERT INTO messages (room_id, user_id, kind, body, request_id, created_at)
         VALUES (?, ?, 'claude_event', ?, ?, ?)`,
      ).run(req.room_id, req.user_id, JSON.stringify(event), requestId, now()).lastInsertRowid);
      beats.set(requestId, now());
      announce(id, MSG.MESSAGE_NEW);
    },

    /**
     * 실행 결과를 반영한다. apply 는 트랜잭션 안에서 DB 만 바꾸고, placeTranscript 는 COMMIT 직전(마지막)에 대화 원본 파일을 놓는다.
     * afterCommit 은 COMMIT 뒤에 파일 삭제·알림을 한다(실패해도 이미 끝난 요청을 되돌리지 않고 기록만 한다)
     */
    finish(requestId, { transcriptVersion, sessionId, apply, placeTranscript, afterCommit } = {}) {
      const req = runningRequest(requestId);
      const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(req.room_id);
      if (transcriptVersion !== room.transcript_version) {
        failAndPump(req, 'VERSION_MISMATCH');
        throw new Error('VERSION_MISMATCH');
      }
      const newVersion = room.transcript_version + 1;
      db.exec('BEGIN');
      try {
        apply?.();
        db.prepare('UPDATE rooms SET transcript_version = ? WHERE id = ?').run(newVersion, room.id);
        if (sessionId) db.prepare('UPDATE rooms SET claude_session_id = ?, fork_pending = 0 WHERE id = ?').run(sessionId, room.id);
        db.prepare("UPDATE messages SET status = 'done', error = NULL WHERE id = ?").run(requestId);
        placeTranscript?.();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        failAndPump(req, 'APPLY_FAILED');
        throw e;
      }
      beats.delete(requestId);
      try { afterCommit?.(); } catch (e) { console.error('afterCommit 실패', e); }
      announce(requestId, MSG.MESSAGE_UPDATE);
      revertInjecting(room.id); // 끝난 뒤에 도착한 끼워 넣기는 다음 요청으로 실행된다
      pump(room.id);
      return { newVersion };
    },

    fail(requestId, reason) {
      const req = db.prepare(
        "SELECT * FROM messages WHERE id = ? AND kind = 'claude_request' AND status = 'running'",
      ).get(requestId);
      if (req) failAndPump(req, reason);
    },

    retry(userId, requestId) {
      const req = db.prepare("SELECT * FROM messages WHERE id = ? AND kind = 'claude_request'").get(requestId);
      if (!req) throw new Error('NOT_FOUND');
      if (req.user_id !== userId || !isMember(db, userId, req.room_id)) throw new Error('FORBIDDEN');
      if (!['held', 'failed', 'cancelled'].includes(req.status)) throw new Error('NOT_RETRYABLE');
      // 새 실행이므로 옛 실행의 답 끝남 표시와 이벤트를 지운다(맥은 요청이 queued 로 바뀌면 옛 이벤트를 버린다)
      db.prepare("UPDATE messages SET status = 'queued', error = NULL, queued_at = ?, answered_at = NULL WHERE id = ?")
        .run(now(), requestId);
      db.prepare("DELETE FROM messages WHERE room_id = ? AND id > ? AND kind = 'claude_event' AND request_id = ?")
        .run(req.room_id, requestId, requestId);
      announce(requestId, MSG.MESSAGE_UPDATE);
      pump(req.room_id);
    },

    /** 요청을 보낸 사람이나 방장이 대기·실행 중 요청을 중단한다 */
    cancel(userId, requestId) {
      const req = db.prepare("SELECT * FROM messages WHERE id = ? AND kind = 'claude_request'").get(requestId);
      if (!req) throw new Error('NOT_FOUND');
      const { owner_id: ownerId } = db.prepare('SELECT owner_id FROM rooms WHERE id = ?').get(req.room_id);
      if (!isMember(db, userId, req.room_id) || (req.user_id !== userId && ownerId !== userId)) throw new Error('FORBIDDEN');
      if (!['queued', 'held', 'running'].includes(req.status)) throw new Error('NOT_CANCELLABLE');
      const wasRunning = req.status === 'running';
      setStatus(requestId, 'cancelled'); // 실행 중이던 요청의 늦은 finish·event 는 NOT_RUNNING 으로 거부된다
      if (wasRunning) dispatchCancel(req.user_id, requestId);
      revertInjecting(req.room_id);
      pump(req.room_id);
    },

    /** 대기 중인 내 요청을 실행 중인 Claude 의 입력으로 바로 보낸다. 결과는 injected 로 돌아온다 */
    inject(userId, requestId) {
      const req = db.prepare("SELECT * FROM messages WHERE id = ? AND kind = 'claude_request'").get(requestId);
      if (!req) throw new Error('NOT_FOUND');
      if (req.user_id !== userId || !isMember(db, userId, req.room_id)) throw new Error('FORBIDDEN');
      if (req.status !== 'queued' || req.body.trimStart().startsWith('/')) throw new Error('NOT_INJECTABLE'); // 스킬 실행은 끼워 넣지 않는다
      const running = db.prepare(
        "SELECT * FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status = 'running' LIMIT 1",
      ).get(req.room_id);
      if (!running) throw new Error('NO_RUNNING');
      injectInto(running, req);
    },

    /** 맥이 답 끝남을 알렸다: running 이고 아직 비었으면 지금 시각으로 채운다 */
    answered(requestId) {
      const r = db.prepare(
        "SELECT 1 FROM messages WHERE id = ? AND kind = 'claude_request' AND status = 'running' AND answered_at IS NULL",
      ).get(requestId);
      if (!r) return;
      db.prepare('UPDATE messages SET answered_at = ? WHERE id = ?').run(now(), requestId);
      announce(requestId, MSG.MESSAGE_UPDATE);
    },

    /** 맥이 끼워 넣기 결과를 알렸다: 넣었으면 injected, 못 넣었으면 대기로 되돌린다 */
    injected(requestId, injectId, ok) {
      const req = db.prepare("SELECT * FROM messages WHERE id = ? AND kind = 'claude_request' AND status = 'injecting'").get(injectId);
      const running = db.prepare("SELECT room_id FROM messages WHERE id = ? AND kind = 'claude_request'").get(requestId);
      if (!req || req.room_id !== running?.room_id) return;
      clearTimeout(injectTimers.get(injectId));
      injectTimers.delete(injectId);
      if (ok === true) setStatus(injectId, 'injected'); else backToQueue(injectId);
      pump(req.room_id);
    },

    /** 방을 나간 사람: 대기 중 요청은 held(LEFT), 실행 중 요청은 실패(LEFT)로 하고 그 맥에 중단을 알린다 */
    onLeave(userId, roomId) {
      const rows = db.prepare(
        "SELECT id FROM messages WHERE room_id = ? AND user_id = ? AND kind = 'claude_request' AND status = 'queued'",
      ).all(roomId, userId);
      for (const r of rows) setStatus(r.id, 'held', 'LEFT');
      const running = db.prepare(
        "SELECT * FROM messages WHERE room_id = ? AND user_id = ? AND kind = 'claude_request' AND status = 'running'",
      ).all(roomId, userId);
      for (const r of running) {
        failAndPump(r, 'LEFT');
        dispatchCancel(userId, r.id);
      }
    },

    recoverOnStart() {
      db.prepare(
        `UPDATE messages SET status = 'failed', error = 'SERVER_RESTART'
         WHERE kind = 'claude_request' AND status = 'running'`,
      ).run();
      db.prepare("UPDATE messages SET status = 'queued', request_id = NULL WHERE kind = 'claude_request' AND status = 'injecting'").run();
      beats.clear();
    },

    pageMessages,

    listMessages: (userId, roomId, opts) => pageMessages(userId, roomId, opts).messages,
  };
}

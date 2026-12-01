import test from 'node:test';
import assert from 'node:assert/strict';
import { MSG } from '@baton/shared/protocol.js';
import { openDb } from '../src/db.js';
import { addUser } from './helpers.js';
import { createRoom, joinRoom } from '../src/rooms.js';
import { createQueue } from '../src/queue.js';

function setup(n = 3) {
  const db = openDb(':memory:');
  const users = [];
  for (let i = 0; i < n; i++) {
    users.push(addUser(db, `u${i}@x.com`, `u${i}`).user.id);
  }
  const room = createRoom(db, users[0], { name: '방' });
  for (const u of users.slice(1)) joinRoom(db, u, { inviteCode: room.inviteCode });
  const env = { t: 1000, online: new Set(users), dispatches: [], cancels: [], injects: [], broadcasts: [] };
  const q = createQueue(db, {
    now: () => env.t,
    isOnline: (u) => env.online.has(u),
    dispatch: (userId, runStart) => env.dispatches.push({ userId, runStart }),
    dispatchCancel: (userId, requestId) => env.cancels.push({ userId, requestId }),
    dispatchInject: (userId, inject) => env.injects.push({ userId, ...inject }),
    injectTimeoutMs: 20,
    broadcast: (roomId, payload) => env.broadcasts.push({ roomId, payload }),
  });
  const status = (id) => {
    const m = q.listMessages(users[0], room.id).find((x) => x.id === id);
    return [m.status, m.error];
  };
  return { db, users, room, env, q, status };
}

test('postMessage 판정', () => {
  const { db, users: [a], room, q } = setup();
  const m = q.postMessage(a, room.id, '  @Claude 안녕');
  assert.equal(m.kind, 'claude_request');
  assert.equal(m.body, '안녕');
  assert.equal(m.userName, 'u0');
  assert.throws(() => q.postMessage(a, room.id, '@claude   '), { message: 'EMPTY_REQUEST' });
  assert.throws(() => q.postMessage(a, room.id, ' / '), { message: 'EMPTY_REQUEST' });
  const slash = q.postMessage(a, room.id, '  /compact');
  assert.equal(slash.kind, 'claude_request');
  assert.equal(slash.body, '/compact');
  const chat = q.postMessage(a, room.id, ' 이메일 a@claude.com ');
  assert.equal(chat.kind, 'chat');
  assert.equal(chat.body, ' 이메일 a@claude.com ');
  assert.throws(() => q.postMessage(a, room.id, '   '), { message: 'INVALID_INPUT' });
  const outsider = addUser(db, 'o@x.com', 'o').user.id;
  assert.throws(() => q.postMessage(outsider, room.id, '안녕'), { message: 'FORBIDDEN' });
  assert.throws(() => q.listMessages(outsider, room.id), { message: 'FORBIDDEN' });
});

test('요청 두 개는 하나씩: A 만 running, finish 후 B dispatch', () => {
  const { users: [a, b], room, env, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  assert.deepEqual(env.dispatches.map((d) => d.userId), [a]);
  assert.deepEqual(status(r1.id), ['running', null]);
  assert.deepEqual(status(r2.id), ['queued', null]);
  assert.ok(env.broadcasts.some((x) => x.payload.type === MSG.MESSAGE_NEW));
  q.finish(r1.id, { transcriptVersion: 0 });
  assert.deepEqual(env.dispatches.map((d) => d.userId), [a, b]);
  assert.equal(env.dispatches[1].runStart.requestId, r2.id);
  assert.deepEqual(status(r2.id), ['running', null]);
});

test('보낸 사람이 오프라인이면 held(OFFLINE) 하고 다음으로', () => {
  const { users: [a, b], room, env, q, status } = setup();
  env.online.delete(a);
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  assert.deepEqual(status(r1.id), ['held', 'OFFLINE']);
  assert.equal(env.dispatches.length, 0);
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  assert.deepEqual(status(r2.id), ['running', null]);
});

test('신호 30초 초과는 TIMEOUT 후 다음 요청 dispatch, heartbeat 로 연장', () => {
  const { users: [a, b], room, env, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  env.t += 29999;
  q.tick();
  assert.deepEqual(status(r1.id), ['running', null]);
  q.heartbeat(r1.id);
  env.t += 29999;
  q.tick();
  assert.deepEqual(status(r1.id), ['running', null]);
  env.t += 2;
  q.tick();
  assert.deepEqual(status(r1.id), ['failed', 'TIMEOUT']);
  assert.deepEqual(status(r2.id), ['running', null]);
  assert.equal(env.dispatches.length, 2);
});

test('finish 버전 불일치는 VERSION_MISMATCH 를 던지고 요청 failed', () => {
  const { users: [a], room, db, q, status } = setup();
  const r = q.postMessage(a, room.id, '@claude 하나');
  assert.throws(() => q.finish(r.id, { transcriptVersion: 5 }), { message: 'VERSION_MISMATCH' });
  assert.deepEqual(status(r.id), ['failed', 'VERSION_MISMATCH']);
  assert.equal(db.prepare('SELECT transcript_version AS v FROM rooms').get().v, 0);
  assert.throws(() => q.finish(r.id, { transcriptVersion: 0 }), { message: 'NOT_RUNNING' });
});

test('apply 가 throw 하면 롤백하고 APPLY_FAILED', () => {
  const { users: [a], room, db, q, status } = setup();
  const r = q.postMessage(a, room.id, '@claude 하나');
  assert.throws(
    () => q.finish(r.id, { transcriptVersion: 0, sessionId: 's1', apply: () => { throw new Error('디스크'); } }),
    { message: '디스크' },
  );
  assert.deepEqual(status(r.id), ['failed', 'APPLY_FAILED']);
  const row = db.prepare('SELECT * FROM rooms').get();
  assert.equal(row.transcript_version, 0);
  assert.equal(row.claude_session_id, null);
});

test('finish 성공: 버전 +1, sessionId 저장, done, apply 호출', () => {
  const { users: [a], room, db, q, status } = setup();
  const r = q.postMessage(a, room.id, '@claude 하나');
  let applied = 0;
  assert.deepEqual(q.finish(r.id, { transcriptVersion: 0, sessionId: 's1', apply: () => applied++ }), { newVersion: 1 });
  assert.equal(applied, 1);
  assert.deepEqual(status(r.id), ['done', null]);
  const row = db.prepare('SELECT * FROM rooms').get();
  assert.equal(row.transcript_version, 1);
  assert.equal(row.claude_session_id, 's1');
  const r2 = q.postMessage(a, room.id, '@claude 둘');
  assert.equal(q.finish(r2.id, { transcriptVersion: 1 }).newVersion, 2);
  assert.equal(db.prepare('SELECT claude_session_id AS s FROM rooms').get().s, 's1');
});

test('onLeave: 그 사람의 running 은 실패(LEFT)·중단 알림, queued 는 held(LEFT), 남의 요청이 이어서 실행된다', () => {
  const { users: [a, b], room, env, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(a, room.id, '@claude 둘');
  const r3 = q.postMessage(b, room.id, '@claude 셋');
  q.onLeave(a, room.id);
  assert.deepEqual(status(r1.id), ['failed', 'LEFT']);
  assert.deepEqual(env.cancels, [{ userId: a, requestId: r1.id }]);
  assert.deepEqual(status(r2.id), ['held', 'LEFT']);
  assert.deepEqual(status(r3.id), ['running', null]); // 나간 사람의 요청이 막지 않는다
  assert.equal(env.dispatches.at(-1).runStart.requestId, r3.id);
  // 다른 방이나 다른 사람의 running 은 건드리지 않는다
  q.onLeave(a, room.id);
  assert.deepEqual(status(r3.id), ['running', null]);
});

test('chatsSince: 마지막 done 요청 이후, 이 요청 이전의 채팅만', () => {
  const { users: [a, b], room, env, q } = setup();
  q.postMessage(a, room.id, '채팅1');
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  assert.deepEqual(env.dispatches[0].runStart.chatsSince, [{ name: 'u0', body: '채팅1' }]);
  q.finish(r1.id, { transcriptVersion: 0, sessionId: 's1' });
  q.postMessage(a, room.id, '채팅2');
  q.postMessage(b, room.id, '채팅3 한글');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  q.postMessage(a, room.id, '요청 뒤 채팅');
  const rs = env.dispatches[1].runStart;
  assert.equal(rs.requestId, r2.id);
  assert.deepEqual(rs.chatsSince, [{ name: 'u0', body: '채팅2' }, { name: 'u1', body: '채팅3 한글' }]);
  assert.equal(rs.sessionId, 's1');
  assert.equal(rs.transcriptVersion, 1);
  assert.equal(rs.requesterName, 'u1');
  assert.equal(rs.body, '둘');
});

test('retry: 보낸 사람만, held/failed 만, 대기열 끝으로', () => {
  const { users: [a, b, c], room, env, q, status } = setup();
  env.online.delete(c);
  const held = q.postMessage(c, room.id, '@claude 보류');
  assert.deepEqual(status(held.id), ['held', 'OFFLINE']);
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  env.t += 10;
  const waiting = q.postMessage(b, room.id, '@claude 대기');
  env.t += 10;
  env.online.add(c);
  assert.throws(() => q.retry(a, held.id), { message: 'FORBIDDEN' });
  q.retry(c, held.id);
  assert.deepEqual(status(held.id), ['queued', null]);
  assert.throws(() => q.retry(a, r1.id), { message: 'NOT_RETRYABLE' });
  q.finish(r1.id, { transcriptVersion: 0 });
  assert.deepEqual(status(waiting.id), ['running', null]);
  assert.throws(() => q.retry(a, r1.id), { message: 'NOT_RETRYABLE' });
  q.finish(waiting.id, { transcriptVersion: 1 });
  assert.deepEqual(status(held.id), ['running', null]);
});

test('retry: 방을 나간 사람은 FORBIDDEN', async () => {
  const { users: [, b], room, env, q, db } = setup();
  const { leaveRoom } = await import('../src/rooms.js');
  env.online.delete(b);
  const held = q.postMessage(b, room.id, '@claude 보류');
  leaveRoom(db, b, room.id);
  env.online.add(b);
  assert.throws(() => q.retry(b, held.id), { message: 'FORBIDDEN' });
});

test('requesterOf: 요청 보낸 사람, 요청이 아니면 null', () => {
  const { users: [a], room, q } = setup();
  const req = q.postMessage(a, room.id, '@claude 하나');
  const chat = q.postMessage(a, room.id, '채팅');
  assert.equal(q.requesterOf(req.id), a);
  assert.equal(q.requesterOf(chat.id), null);
  assert.equal(q.requesterOf(9999), null);
});

test('appendEvent: running 이 아니면 NOT_RUNNING, 맞으면 claude_event 저장', () => {
  const { users: [a, b], room, q } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  assert.throws(() => q.appendEvent(r2.id, { x: 1 }), { message: 'NOT_RUNNING' });
  q.appendEvent(r1.id, { type: 'text', text: '안녕' });
  const ev = q.listMessages(a, room.id).find((m) => m.kind === 'claude_event');
  assert.equal(ev.requestId, r1.id);
  assert.equal(ev.userId, a);
  assert.deepEqual(JSON.parse(ev.body), { type: 'text', text: '안녕' });
});

test('recoverOnStart: running 은 failed(SERVER_RESTART)', () => {
  const { users: [a], room, q, status } = setup();
  const r = q.postMessage(a, room.id, '@claude 하나');
  q.recoverOnStart();
  assert.deepEqual(status(r.id), ['failed', 'SERVER_RESTART']);
});

test('fail: running 만 failed, 다음 요청 진행', () => {
  const { users: [a, b], room, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  q.fail(r2.id, 'X');
  assert.deepEqual(status(r2.id), ['queued', null]);
  q.fail(r1.id, 'LIMIT');
  assert.deepEqual(status(r1.id), ['failed', 'LIMIT']);
  assert.deepEqual(status(r2.id), ['running', null]);
});

test('다른 방의 running 은 이 방 대기열을 막지 않는다', () => {
  const { db, users: [a, b], room, env, q } = setup();
  const room2 = createRoom(db, b, { name: '방2' });
  q.postMessage(a, room.id, '@claude 하나');
  q.postMessage(b, room2.id, '@claude 둘');
  assert.deepEqual(env.dispatches.map((d) => d.runStart.roomId), [room.id, room2.id]);
});

test('listMessages 는 마지막 limit 개를 id 오름차순으로', () => {
  const { users: [a], room, q } = setup();
  for (let i = 0; i < 5; i++) q.postMessage(a, room.id, `m${i}`);
  assert.deepEqual(q.listMessages(a, room.id, { limit: 3 }).map((m) => m.body), ['m2', 'm3', 'm4']);
});

test('pageMessages: beforeId 로 이전 페이지·hasMore, 멤버만', () => {
  const { db, users: [a], room, q } = setup();
  for (let i = 0; i < 5; i++) q.postMessage(a, room.id, `m${i}`);
  const p1 = q.pageMessages(a, room.id, { limit: 2 });
  assert.deepEqual([p1.messages.map((m) => m.body), p1.hasMore], [['m3', 'm4'], true]);
  const p2 = q.pageMessages(a, room.id, { limit: 2, beforeId: p1.messages[0].id });
  assert.deepEqual([p2.messages.map((m) => m.body), p2.hasMore], [['m1', 'm2'], true]);
  const p3 = q.pageMessages(a, room.id, { limit: 2, beforeId: p2.messages[0].id });
  assert.deepEqual([p3.messages.map((m) => m.body), p3.hasMore], [['m0'], false]);
  assert.equal(q.pageMessages(a, room.id).hasMore, false); // 기본 limit 500 이면 전부
  const outsider = addUser(db, 'o@x.com', 'o').user.id;
  assert.throws(() => q.pageMessages(outsider, room.id, { beforeId: 99 }), { message: 'FORBIDDEN' });
});

test('pageMessages: 잘린 경계의 Claude 요청은 요청 행까지 넓혀 반쪽 이벤트가 없다', () => {
  const { users: [a], room, q } = setup();
  q.postMessage(a, room.id, 'old0');
  q.postMessage(a, room.id, 'old1');
  const req = q.postMessage(a, room.id, '@claude 하나');
  q.appendEvent(req.id, { n: 1 });
  q.postMessage(a, room.id, 'mid'); // 실행 중에 온 채팅도 범위 안이면 같이 온다
  q.appendEvent(req.id, { n: 2 });
  q.appendEvent(req.id, { n: 3 });
  q.finish(req.id, { transcriptVersion: 0 });
  q.postMessage(a, room.id, 'new0');
  q.postMessage(a, room.id, 'new1');
  // 최근 4행은 [이벤트 2·3, new0, new1] 이라 요청 행(과 이벤트 1, mid)이 잘린다
  const p1 = q.pageMessages(a, room.id, { limit: 4 });
  const bodies = p1.messages.map((m) => m.body);
  assert.deepEqual(bodies.filter((b) => !b.startsWith('{')), ['하나', 'mid', 'new0', 'new1']);
  assert.equal(p1.messages.filter((m) => m.kind === 'claude_event').length, 3);
  assert.equal(p1.messages[0].id, req.id);
  assert.equal(p1.hasMore, true);
  // 다음 페이지는 요청 앞에서 이어지고 이벤트가 하나도 없다
  const p2 = q.pageMessages(a, room.id, { limit: 4, beforeId: p1.messages[0].id });
  assert.deepEqual([p2.messages.map((m) => m.body), p2.hasMore], [['old0', 'old1'], false]);
});

test('cancel: 대기·보류 요청은 바로 cancelled, dispatchCancel 은 부르지 않는다', () => {
  const { users: [a, b, c], room, env, q, status } = setup();
  env.online.delete(c);
  const held = q.postMessage(c, room.id, '@claude 보류');
  q.postMessage(a, room.id, '@claude 하나');
  const waiting = q.postMessage(b, room.id, '@claude 대기');
  q.cancel(b, waiting.id);
  assert.deepEqual(status(waiting.id), ['cancelled', null]);
  q.cancel(c, held.id);
  assert.deepEqual(status(held.id), ['cancelled', null]);
  assert.deepEqual(env.cancels, []);
  assert.ok(env.broadcasts.some((x) => x.payload.type === MSG.MESSAGE_UPDATE && x.payload.message.status === 'cancelled'));
});

test('cancel: 실행 중이면 cancelled + dispatchCancel(요청자) + 다음 요청 dispatch, 늦은 finish 는 거부', () => {
  const { users: [a, b], room, env, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  q.cancel(a, r1.id);
  assert.deepEqual(status(r1.id), ['cancelled', null]);
  assert.deepEqual(env.cancels, [{ userId: a, requestId: r1.id }]);
  assert.deepEqual(env.dispatches.map((d) => d.userId), [a, b]);
  assert.deepEqual(status(r2.id), ['running', null]);
  assert.throws(() => q.finish(r1.id, { transcriptVersion: 0 }), { message: 'NOT_RUNNING' });
  assert.deepEqual(status(r1.id), ['cancelled', null]);
});

test('cancel: 남·비방장은 FORBIDDEN, 방장은 남의 요청도 취소, 비멤버는 FORBIDDEN', () => {
  const { db, users: [owner, b, c], room, q, status } = setup();
  q.postMessage(owner, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  assert.throws(() => q.cancel(c, r2.id), { message: 'FORBIDDEN' });
  q.cancel(owner, r2.id); // 방장
  assert.deepEqual(status(r2.id), ['cancelled', null]);
  const outsider = addUser(db, 'o@x.com', 'o').user.id;
  const r3 = q.postMessage(b, room.id, '@claude 셋');
  assert.throws(() => q.cancel(outsider, r3.id), { message: 'FORBIDDEN' });
  assert.throws(() => q.cancel(owner, 9999), { message: 'NOT_FOUND' });
});

test('cancel: 끝난 요청은 NOT_CANCELLABLE, cancelled 는 retry 로 다시 대기열에', () => {
  const { users: [a], room, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  q.finish(r1.id, { transcriptVersion: 0 });
  assert.throws(() => q.cancel(a, r1.id), { message: 'NOT_CANCELLABLE' });
  const r2 = q.postMessage(a, room.id, '@claude 둘');
  q.cancel(a, r2.id);
  assert.throws(() => q.cancel(a, r2.id), { message: 'NOT_CANCELLABLE' });
  q.retry(a, r2.id);
  assert.deepEqual(status(r2.id), ['running', null]);
});

test('inject: 대기 요청이 injecting 이 되고 실행 중 요청자에게 [추가 - 이름] 글이 간다', () => {
  const { users: [a, b], room, env, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘\n줄바꿈');
  q.inject(b, r2.id);
  assert.deepEqual(status(r2.id), ['injecting', null]);
  assert.deepEqual(env.injects, [{ userId: a, requestId: r1.id, injectId: r2.id, text: '[추가 - u1]\n둘\n줄바꿈' }]);
  assert.ok(env.broadcasts.some((x) => x.payload.type === MSG.MESSAGE_UPDATE && x.payload.message.id === r2.id && x.payload.message.status === 'injecting'));
  // pump 는 injecting 을 집지 않는다
  q.finish(r1.id, { transcriptVersion: 0 });
  assert.deepEqual(status(r2.id), ['running', null]); // finish 가 queued 로 되돌린 뒤 다음 요청으로 실행
});

test('inject: 결과 ok 면 injected(다음 요청으로 실행되지 않음), 아니면 queued 로 순서 그대로 복귀', () => {
  const { users: [a, b], room, env, q, status, db } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  const r3 = q.postMessage(b, room.id, '@claude 셋');
  q.inject(b, r3.id);
  q.injected(r1.id, r3.id, true);
  assert.deepEqual(status(r3.id), ['injected', null]);
  const parentOf = (id) => db.prepare('SELECT request_id FROM messages WHERE id = ?').get(id).request_id;
  assert.equal(parentOf(r3.id), r1.id); // 화면이 부모 상태를 따라 보이도록 부모를 적는다
  q.inject(b, r2.id);
  assert.equal(parentOf(r2.id), r1.id);
  q.injected(r1.id, r2.id, false); // 늦음: 이미 stdin 이 닫힘
  assert.deepEqual(status(r2.id), ['queued', null]);
  assert.equal(parentOf(r2.id), null); // 대기로 돌아오면 부모 표시도 지운다
  q.injected(r1.id, r2.id, true); // injecting 이 아니면 무시
  assert.deepEqual(status(r2.id), ['queued', null]);
  q.finish(r1.id, { transcriptVersion: 0 });
  assert.equal(env.dispatches[1].runStart.requestId, r2.id); // injected 인 r3 은 건너뛴다
  q.finish(r2.id, { transcriptVersion: 1 });
  assert.equal(env.dispatches.length, 2);
  assert.deepEqual(status(r3.id), ['injected', null]);
});

test('inject: 본인·대기 상태·스킬 아님·실행 중 요청 있음만', () => {
  const { db, users: [a, b], room, q } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  const slash = q.postMessage(b, room.id, '/compact');
  assert.throws(() => q.inject(a, r2.id), { message: 'FORBIDDEN' }); // 남의 요청
  assert.throws(() => q.inject(b, slash.id), { message: 'NOT_INJECTABLE' });
  assert.throws(() => q.inject(a, r1.id), { message: 'NOT_INJECTABLE' }); // running
  assert.throws(() => q.inject(a, 9999), { message: 'NOT_FOUND' });
  q.inject(b, r2.id);
  assert.throws(() => q.inject(b, r2.id), { message: 'NOT_INJECTABLE' }); // 이미 injecting
  db.prepare("UPDATE messages SET status = 'failed' WHERE id = ?").run(r1.id); // 실행 중 요청이 사라진 틈
  db.prepare("UPDATE messages SET status = 'queued' WHERE id = ?").run(r2.id);
  assert.throws(() => q.inject(b, r2.id), { message: 'NO_RUNNING' });
});

test('inject: 실행이 끝나거나 실패·중단되면 injecting 은 queued 로 돌아온다', () => {
  for (const end of [
    (q, r1) => q.finish(r1, { transcriptVersion: 0 }),
    (q, r1) => q.fail(r1, 'BOOM'),
    (q, r1, a) => q.cancel(a, r1),
  ]) {
    const { users: [a, b], room, env, q, status } = setup();
    const r1 = q.postMessage(a, room.id, '@claude 하나');
    const r2 = q.postMessage(b, room.id, '@claude 둘');
    q.inject(b, r2.id);
    end(q, r1.id, a);
    assert.notEqual(status(r2.id)[0], 'injecting');
    assert.equal(env.dispatches.at(-1).runStart.requestId, r2.id); // 되돌아온 뒤 다음 요청으로 실행
  }
});

test('inject: 서버 재시작 정리는 injecting 을 queued 로, 15초(테스트 20ms) 안에 답이 없으면 queued 로', async () => {
  const { db, users: [a, b], room, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  q.inject(b, r2.id);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(status(r2.id), ['queued', null]);
  q.inject(b, r2.id);
  q.recoverOnStart();
  assert.deepEqual(status(r2.id), ['queued', null]);
  assert.deepEqual(status(r1.id), ['failed', 'SERVER_RESTART']);
  assert.ok(db);
});

test('answered: running 이고 비었을 때만 채우고 message.update, answeredAt 이 메시지에 실린다', () => {
  const { users: [a], room, env, q } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  assert.equal(r1.answeredAt, null);
  q.answered(9999); // 없는 요청은 무시
  env.t = 2000;
  env.broadcasts.length = 0;
  q.answered(r1.id);
  const get = () => q.listMessages(a, room.id).find((x) => x.id === r1.id);
  assert.equal(get().answeredAt, 2000);
  assert.equal(get().status, 'running');
  assert.ok(env.broadcasts.some((x) => x.payload.type === MSG.MESSAGE_UPDATE && x.payload.message.answeredAt === 2000));
  env.t = 3000;
  q.answered(r1.id); // 이미 채워졌으면 그대로
  assert.equal(get().answeredAt, 2000);
});

test('답 끝남 뒤 새 Claude 요청은 누구 것이든 바로 넣는다(부모 request_id), / 요청은 대기', () => {
  const { users: [a, b], room, env, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  const before = q.postMessage(b, room.id, '@claude 답 전'); // answered 가 없으면 지금처럼 대기
  assert.deepEqual(status(before.id), ['queued', null]);
  assert.equal(env.injects.length, 0);
  q.answered(r1.id);
  const r2 = q.postMessage(b, room.id, '@claude 둘');
  assert.deepEqual(status(r2.id), ['injecting', null]);
  assert.equal(q.listMessages(a, room.id).find((x) => x.id === r2.id).requestId, r1.id);
  assert.deepEqual(env.injects, [{ userId: a, requestId: r1.id, injectId: r2.id, text: '[추가 - u1]\n둘' }]);
  q.injected(r1.id, r2.id, true);
  assert.deepEqual(status(r2.id), ['injected', null]);
  const slash = q.postMessage(b, room.id, '/compact');
  assert.deepEqual(status(slash.id), ['queued', null]);
  const chat = q.postMessage(b, room.id, '그냥 채팅');
  assert.equal(chat.kind, 'chat');
  assert.equal(env.injects.length, 1);
  // 넣기 실패면 부모 표시를 지우고 대기로 돌아온다
  const r3 = q.postMessage(b, room.id, '@claude 셋');
  q.injected(r1.id, r3.id, false);
  assert.deepEqual(status(r3.id), ['queued', null]);
  assert.equal(q.listMessages(a, room.id).find((x) => x.id === r3.id).requestId, null);
});

test('finish: afterCommit 은 COMMIT 뒤에 한 번, apply·placeTranscript 가 던지면 부르지 않고 롤백한다. afterCommit 실패는 이미 끝난 요청을 되돌리지 않는다', () => {
  const { db, users: [a], room, q, status } = setup();
  const order = [];
  const versionOf = () => db.prepare('SELECT transcript_version AS v FROM rooms').get().v;
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  assert.throws(() => q.finish(r1.id, {
    transcriptVersion: 0, apply: () => { order.push('apply'); throw new Error('디스크'); }, afterCommit: () => order.push('after'),
  }), { message: '디스크' });
  assert.deepEqual(order, ['apply']);
  assert.deepEqual(status(r1.id), ['failed', 'APPLY_FAILED']);

  const r2 = q.postMessage(a, room.id, '@claude 둘');
  assert.throws(() => q.finish(r2.id, {
    transcriptVersion: 0, apply: () => order.push('apply2'), placeTranscript: () => { throw new Error('파일'); }, afterCommit: () => order.push('after'),
  }), { message: '파일' });
  assert.equal(versionOf(), 0); // DB 는 되돌려졌다
  assert.deepEqual(order, ['apply', 'apply2']);

  const r3 = q.postMessage(a, room.id, '@claude 셋');
  const seen = [];
  const res = q.finish(r3.id, {
    transcriptVersion: 0,
    apply: () => seen.push('apply'),
    placeTranscript: () => seen.push(`place:${db.prepare('SELECT status FROM messages WHERE id = ?').get(r3.id).status}`), // 아직 COMMIT 전
    afterCommit: () => { seen.push(`after:${db.prepare('SELECT status FROM messages WHERE id = ?').get(r3.id).status}`); throw new Error('알림'); },
  });
  assert.deepEqual(seen, ['apply', 'place:done', 'after:done']); // 같은 연결이라 COMMIT 전 변경도 보이므로 순서만 확인한다
  assert.deepEqual(res, { newVersion: 1 });
  assert.deepEqual(status(r3.id), ['done', null]);
});

test('retry: 답 끝남 시각과 옛 이벤트를 지우고(다른 요청의 이벤트는 둔다), heartbeat 은 running 여부를 돌려준다', () => {
  const { db, users: [a], room, q, status } = setup();
  const r1 = q.postMessage(a, room.id, '@claude 하나');
  assert.equal(q.heartbeat(r1.id), true);
  q.appendEvent(r1.id, { type: 'text', text: '옛' });
  q.answered(r1.id);
  q.fail(r1.id, 'X');
  assert.equal(q.heartbeat(r1.id), false);
  const r2 = q.postMessage(a, room.id, '@claude 둘'); // r1 이 끝났으니 바로 실행 중
  q.appendEvent(r2.id, { type: 'text', text: '둘의 이벤트' });
  const events = (id) => db.prepare("SELECT COUNT(*) AS c FROM messages WHERE kind = 'claude_event' AND request_id = ?").get(id).c;
  assert.deepEqual([events(r1.id), events(r2.id)], [1, 1]);
  q.retry(a, r1.id);
  assert.deepEqual([events(r1.id), events(r2.id)], [0, 1]);
  assert.equal(db.prepare('SELECT answered_at AS t FROM messages WHERE id = ?').get(r1.id).t, null);
  assert.deepEqual(status(r1.id), ['queued', null]);
});

test('채팅·요청 본문은 20만 자까지', () => {
  const { users: [a], room, q } = setup();
  assert.throws(() => q.postMessage(a, room.id, 'a'.repeat(200001)), { message: 'INVALID_INPUT' });
  assert.throws(() => q.postMessage(a, room.id, `@claude ${'a'.repeat(200001)}`), { message: 'INVALID_INPUT' });
  assert.equal(q.postMessage(a, room.id, 'a'.repeat(200000)).kind, 'chat');
});

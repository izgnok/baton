import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { MSG } from '@baton/shared/protocol.js';
import { createEnv, twoUserRoom, timeout, sleep, bundleOf, H1, H2 } from './env.js';

// 2026-12-01 점검 후속 수정(서버)

const msgOf = async (c, roomId, id) => (await c.ok(MSG.ROOM_OPEN, { roomId })).messages.find((m) => m.id === id);
const FINISH = { sharedChanges: [] };

test('A1: 잘못된 웹소켓 프레임(UTF-8 오류·크기 초과)이 와도 서버는 살아 있고 그 연결만 끊긴다', async () => {
  const env = await createEnv();
  try {
    const u = await env.signup('a1');
    // 로그인 전 잘못된 UTF-8
    const raw = await env.connect();
    const closed = once(raw.ws, 'close');
    raw.ws.send(Buffer.from([0xff, 0xfe, 0xfd]), { binary: false });
    await timeout(closed);
    // 로그인 후 잘못된 UTF-8, 다른 연결은 영향 없음
    const A = await env.login(u);
    const B = await env.login(u);
    const aClosed = once(A.ws, 'close');
    A.ws.send(Buffer.from([0xc3, 0x28]), { binary: false });
    await timeout(aClosed);
    assert.equal((await B.req(MSG.ROOM_LIST)).ok, true);
    // 상한(50MB) 초과 프레임
    const C = await env.login(u);
    const cClosed = once(C.ws, 'close');
    C.ws.send(Buffer.alloc(51 * 1024 * 1024, 0x61), { binary: false });
    await timeout(cClosed, 15000);
    // 서버는 새 연결도 받는다
    const D = await env.login(u);
    assert.equal((await D.req(MSG.ROOM_LIST)).ok, true);
    await Promise.all([B.close(), D.close()]);
  } finally { await env.close(); }
});

test('C15: ping 에 pong 이 없는 연결은 끊고, 응답하는 연결은 유지한다', async () => {
  const env = await createEnv({ pingIntervalMs: 80 });
  try {
    const u = await env.signup('c15');
    const dead = await env.login(u, { autoPong: false });
    const live = await env.login(u);
    await timeout(once(dead.ws, 'close'), 3000);
    assert.equal(live.closed, false);
    assert.equal((await live.req(MSG.ROOM_LIST)).ok, true);
    await live.close();
  } finally { await env.close(); }
});

test('C1: 방을 나가면 그 사람의 실행 중 요청은 LEFT 로 실패하고, 나간 사람은 결과·이벤트·신호·승인을 못 올린다', async () => {
  const env = await createEnv();
  try {
    const { A, B, room, run } = await twoUserRoom(env, 'c1');
    const id = await run(B); // 방장이 아닌 B 의 요청
    const cancelP = B.next((m) => m.type === MSG.RUN_CANCEL);
    const failed = A.next((m) => m.type === MSG.MESSAGE_UPDATE && m.message.id === id && m.message.status === 'failed');
    await B.ok(MSG.ROOM_LEAVE, { roomId: room.id });
    assert.equal((await timeout(failed)).message.error, 'LEFT');
    assert.equal((await timeout(cancelP)).requestId, id);
    for (const [type, extra] of [
      [MSG.RUN_EVENT, { event: { type: 'text', text: 'x' } }],
      [MSG.RUN_HEARTBEAT, {}],
      [MSG.RUN_APPROVAL, { state: 'pending', toolName: 'Bash' }],
      [MSG.RUN_FAIL, { reason: 'X' }],
      [MSG.RUN_FINISH, { transcriptVersion: 0, transcript: 'LEAK', ...FINISH }],
    ]) {
      assert.equal((await B.req(type, { requestId: id, ...extra })).error, 'FORBIDDEN', type);
    }
    assert.equal(fs.existsSync(path.join(env.roomDir(room.id), 'transcript.jsonl')), false);
    // 나간 사람의 요청이 방 대기열을 막지 않는다
    const next = await run(A);
    assert.ok(next > id);
    await Promise.all([A.close(), B.close()]);
  } finally { await env.close(); }
});

test('C1: 끝난 요청의 결과를 방을 나간 사람이 다시 올릴 수 없다(멤버 확인)', async () => {
  const env = await createEnv();
  try {
    const { A, B, room, run } = await twoUserRoom(env, 'c1b');
    const id = await run(B);
    assert.deepEqual(await B.ok(MSG.RUN_HEARTBEAT, { requestId: id }), { running: true });
    await B.ok(MSG.RUN_FINISH, { requestId: id, transcriptVersion: 0, transcript: '', ...FINISH });
    assert.deepEqual(await B.ok(MSG.RUN_HEARTBEAT, { requestId: id }), { running: false }); // 약속 4: 끝났으면 false
    await B.ok(MSG.ROOM_LEAVE, { roomId: room.id });
    assert.equal((await B.req(MSG.RUN_HEARTBEAT, { requestId: id })).error, 'FORBIDDEN');
    await Promise.all([A.close(), B.close()]);
  } finally { await env.close(); }
});

test('C1: run.approval 은 state·toolName 을 검사하고 실행 중 요청일 때만 방에 전달한다', async () => {
  const env = await createEnv();
  try {
    const { A, B, run } = await twoUserRoom(env, 'ap');
    const id = await run(A);
    for (const bad of [{ state: 'hack' }, { state: undefined }, { state: 'pending', toolName: 'x'.repeat(201) }, { state: 'pending', toolName: { a: 1 } }]) {
      assert.equal((await A.req(MSG.RUN_APPROVAL, { requestId: id, toolName: 'Bash', ...bad })).error, 'INVALID_INPUT', JSON.stringify(bad));
    }
    await sleep(50);
    assert.equal(B.has((m) => m.type === MSG.RUN_APPROVAL), false);
    const ap = B.next((m) => m.type === MSG.RUN_APPROVAL);
    await A.ok(MSG.RUN_APPROVAL, { requestId: id, state: 'pending', toolName: 'x'.repeat(200) });
    assert.equal((await timeout(ap)).state, 'pending');
    await A.ok(MSG.RUN_APPROVAL, { requestId: id, state: 'resolved' }); // toolName 생략 가능
    // 끝난 요청의 승인은 전달하지 않는다
    await A.ok(MSG.RUN_FAIL, { requestId: id, reason: 'X' });
    B.pushes.length = 0;
    assert.equal((await A.req(MSG.RUN_APPROVAL, { requestId: id, state: 'pending', toolName: 'Bash' })).error, 'FORBIDDEN');
    await sleep(50);
    assert.equal(B.has((m) => m.type === MSG.RUN_APPROVAL), false);
    await Promise.all([A.close(), B.close()]);
  } finally { await env.close(); }
});

test('C2: 같은 사람이 맥 두 대로 접속해도 제어·끼워 넣기는 RUN_START 를 받은 연결 하나에만 간다', async () => {
  const env = await createEnv();
  try {
    const a = await env.signup('c2-a');
    const b = await env.signup('c2-b');
    const A1 = await env.login(a);
    const A2 = await env.login(a); // 나중에 접속한 연결이 실행을 받는다
    const B = await env.login(b);
    const room = await A1.ok(MSG.ROOM_CREATE, { name: '두 대' });
    await B.ok(MSG.ROOM_JOIN, { inviteCode: room.inviteCode });
    const started = A2.next((m) => m.type === MSG.RUN_START);
    const r1 = await A1.ok(MSG.CHAT_SEND, { roomId: room.id, text: '@claude 하나' });
    await timeout(started);
    assert.equal(A1.has((m) => m.type === MSG.RUN_START), false);

    // 제어
    const ctl = A2.next((m) => m.type === MSG.RUN_CONTROL);
    const p = B.req(MSG.TASK_OUTPUT, { requestId: r1.id, taskId: 't1' });
    const got = await timeout(ctl);
    await A2.ok(MSG.RUN_CONTROL_RESULT, { controlId: got.controlId, ok: true, response: {} });
    assert.equal((await timeout(p)).ok, true);

    // 끼워 넣기
    const r2 = await B.ok(MSG.CHAT_SEND, { roomId: room.id, text: '@claude 둘' });
    const inj = A2.next((m) => m.type === MSG.RUN_INJECT);
    await B.ok(MSG.REQUEST_INJECT, { requestId: r2.id });
    assert.equal((await timeout(inj)).injectId, r2.id);
    await sleep(100);
    assert.equal(A1.has((m) => m.type === MSG.RUN_CONTROL || m.type === MSG.RUN_INJECT), false);

    // 그 연결이 끊기면 다른 연결이 남아 있어도 제어는 실패한다
    await A2.close();
    await sleep(50);
    assert.equal((await B.req(MSG.TASK_OUTPUT, { requestId: r1.id, taskId: 't1' })).error, 'NOT_RUNNING');
    assert.equal(A1.has((m) => m.type === MSG.RUN_CONTROL), false);
    await Promise.all([A1.close(), B.close()]);
  } finally { await env.close(); }
});

test('C3: 다시 보내기는 답 끝남 표시와 옛 이벤트를 지운다', async () => {
  const env = await createEnv();
  try {
    const { A, B, room, run } = await twoUserRoom(env, 'c3');
    const id = await run(A);
    await A.ok(MSG.RUN_EVENT, { requestId: id, event: { type: 'text', text: '옛 이벤트' } });
    await A.ok(MSG.RUN_EVENT, { requestId: id, event: { type: 'rooms_answer_done' } });
    assert.ok((await msgOf(A, room.id, id)).answeredAt > 0);
    await A.ok(MSG.RUN_FAIL, { requestId: id, reason: 'X' });
    const events = async () => (await A.ok(MSG.ROOM_OPEN, { roomId: room.id })).messages.filter((m) => m.kind === 'claude_event');
    assert.equal((await events()).length, 1);

    const restarted = A.next((m) => m.type === MSG.RUN_START);
    await A.ok(MSG.REQUEST_RETRY, { requestId: id });
    await timeout(restarted);
    const m = await msgOf(A, room.id, id);
    assert.deepEqual([m.status, m.answeredAt], ['running', null]);
    assert.equal((await events()).length, 0);
    // 새 실행은 답이 끝나지 않았으므로 남의 요청이 바로 끼워 넣어지지 않고 대기한다
    assert.equal((await B.ok(MSG.CHAT_SEND, { roomId: room.id, text: '@claude 또' })).status, 'queued');
    await Promise.all([A.close(), B.close()]);
  } finally { await env.close(); }
});

// 레포 하나와 올라간 조각이 있는 방. 다음 실행에서 쓸 도우미를 돌려준다
async function codeRoom(env, prefix) {
  const ctx = await twoUserRoom(env, prefix);
  ctx.version = 0;
  const id0 = await ctx.run(ctx.A);
  ctx.repo = await ctx.A.ok(MSG.ROOM_REPO_SET, { requestId: id0, remoteUrl: 'git@h:a/r.git', baseBranch: 'develop' });
  ctx.upload = async (id, body = bundleOf('x')) => (await (await env.put(`/rooms/${ctx.room.id}/code-upload?requestId=${id}`, ctx.a.token, body)).json()).uploadId;
  ctx.entry = (uploadId, extra = {}) => ({
    repoId: ctx.repo.id, baseBranch: 'develop', baseCommit: H1, snapshot: H2, prevSnapshot: null, uploadId, ...extra,
  });
  ctx.finish = (id, extra = {}) => ctx.A.req(MSG.RUN_FINISH, { requestId: id, transcriptVersion: ctx.version, transcript: '', ...FINISH, ...extra });
  ctx.finishOk = async (id, extra) => {
    const r = await ctx.finish(id, extra);
    assert.equal(r.ok, true, r.error);
    ctx.version += 1;
    return r.data;
  };
  ctx.part = path.join(env.roomDir(ctx.room.id), 'code', `${ctx.repo.id}-1.bundle`);
  ctx.id0 = id0;
  return ctx;
}

test('C4·약속2: 검사에서 막히면 이미 있는 파일(조각·공유 파일)과 코드 상태가 그대로이고 알림도 없다. 성공하면 COMMIT 뒤에 지우고 알린다', async () => {
  const env = await createEnv();
  try {
    const c = await codeRoom(env, 'c4');
    const { A, B, room, repo } = c;
    // 조각 하나와 공유 파일 하나를 만들어 둔다
    const up = await c.upload(c.id0);
    assert.deepEqual(await c.finishOk(c.id0, {
      codeStates: [c.entry(up)],
      sharedChanges: [{ path: 'keep.md', contentBase64: Buffer.from('K').toString('base64') }],
    }), { newVersion: 1, skippedRepoIds: [] });
    assert.equal(fs.existsSync(c.part), true);
    await timeout(B.next((m) => m.type === MSG.CODE_CHANGED));
    const sharedFile = path.join(env.roomDir(room.id), 'shared', 'keep.md');

    // 코드 상태 비우기 + 공유 파일 삭제 + 나쁜 경로 → BAD_PATH. 아무것도 지워지지 않는다
    B.pushes.length = 0; // 앞 성공의 알림은 버린다
    const id1 = await c.run(A);
    const bad = await c.finish(id1, {
      codeStates: [{ repoId: repo.id, baseBranch: 'develop', snapshot: null, uploadId: null }],
      sharedChanges: [{ path: 'keep.md', contentBase64: null }, { path: '../evil', contentBase64: 'eA==' }],
    });
    assert.equal(bad.error, 'BAD_PATH');
    assert.equal(fs.existsSync(c.part), true);
    assert.equal(fs.existsSync(sharedFile), true);
    assert.notEqual((await A.ok(MSG.ROOM_OPEN, { roomId: room.id })).state.repos[0].code, null);
    await sleep(80);
    assert.equal(B.has((m) => m.type === MSG.CODE_CHANGED || m.type === MSG.SHARED_CHANGED), false);
    assert.deepEqual([(await msgOf(A, room.id, id1)).status, (await msgOf(A, room.id, id1)).error], ['failed', 'BAD_PATH']);

    // 성공: 파일이 지워지고 알림이 간다
    const id2 = await c.run(A);
    const changed = B.next((m) => m.type === MSG.CODE_CHANGED);
    const shared = B.next((m) => m.type === MSG.SHARED_CHANGED);
    await c.finishOk(id2, {
      codeStates: [{ repoId: repo.id, baseBranch: 'develop', snapshot: null, uploadId: null }],
      sharedChanges: [{ path: 'keep.md', contentBase64: null }],
    });
    await timeout(changed);
    await timeout(shared);
    assert.equal(fs.existsSync(c.part), false);
    assert.equal(fs.existsSync(sharedFile), false);
    assert.equal((await A.ok(MSG.ROOM_OPEN, { roomId: room.id })).state.repos[0].code, null);
    await Promise.all([A.close(), B.close()]);
  } finally { await env.close(); }
});

test('약속2: RUN_FINISH 응답의 skippedRepoIds 는 서버가 적용하지 않고 건너뛴 레포 id', async () => {
  const env = await createEnv();
  try {
    const c = await codeRoom(env, 'sk');
    const up = await c.upload(c.id0);
    const up2 = await c.upload(c.id0, bundleOf('y'));
    const data = await c.finishOk(c.id0, {
      codeStates: [c.entry(up, { baseBranch: 'other' }), // 서버의 지금 기준 브랜치와 다름 → 건너뜀
        { repoId: 99999, baseBranch: 'develop', baseCommit: H1, snapshot: H2, prevSnapshot: null, uploadId: up2 }], // 이 방 레포가 아님 → 건너뜀
    });
    assert.deepEqual(data.skippedRepoIds.sort(), [c.repo.id, 99999].sort());
    assert.equal(fs.existsSync(c.part), false);
    // 이어 붙이기가 어긋나도(prevSnapshot 불일치) 건너뜀
    const id1 = await c.run(c.A);
    const up3 = await c.upload(id1);
    assert.deepEqual((await c.finishOk(id1, { codeStates: [c.entry(up3)] })).skippedRepoIds, []);
    const id2 = await c.run(c.A);
    const up4 = await c.upload(id2);
    assert.deepEqual((await c.finishOk(id2, { codeStates: [c.entry(up4, { prevSnapshot: '3'.repeat(40) })] })).skippedRepoIds, [c.repo.id]);
    await Promise.all([c.A.close(), c.B.close()]);
  } finally { await env.close(); }
});

test('약속1: PUT transcript-upload — 요청자·실행 중만, RUN_FINISH 의 transcriptUploadId 가 대화 원본 자리로 옮겨진다', async () => {
  const env = await createEnv({ maxTranscript: 64 });
  try {
    const { a, b, A, B, room, run } = await twoUserRoom(env, 'tu');
    const id = await run(A);
    const url = (rid = id, rm = room.id) => `/rooms/${rm}/transcript-upload?requestId=${rid}`;
    assert.equal((await env.put(url(), null, 'x')).status, 401);
    assert.equal((await env.put(url(), b.token, 'x')).status, 403); // 요청자가 아님
    assert.equal((await env.put(url(999999), a.token, 'x')).status, 403);
    assert.equal((await env.put(url(id, 999999), a.token, 'x')).status, 403);
    // 상한(64바이트) 초과 → 413, 임시 파일 없음
    const big = await env.put(url(), a.token, 'x'.repeat(65));
    assert.deepEqual([big.status, (await big.json()).error], [413, 'TRANSCRIPT_TOO_BIG']);
    const codeDir = path.join(env.roomDir(room.id), 'code');
    const uploads = () => (fs.existsSync(codeDir) ? fs.readdirSync(codeDir).filter((n) => n.startsWith('.upload-')) : []);
    assert.deepEqual(uploads(), []);

    const text = '{"t":"한글"}\n'.repeat(3);
    const r = await env.put(url(), a.token, text);
    assert.equal(r.status, 200);
    const { uploadId } = await r.json();
    assert.match(uploadId, /^[0-9a-f]{32}$/);
    assert.equal(uploads().length, 1);
    // transcript 와 transcriptUploadId 를 둘 다·둘 다 안 주거나, 없는 uploadId 는 INVALID_INPUT(요청 실패)
    assert.equal((await A.req(MSG.RUN_FINISH, { requestId: id, transcriptVersion: 0, transcript: 'x', transcriptUploadId: uploadId, ...FINISH })).error, 'INVALID_INPUT');
    assert.equal((await msgOf(A, room.id, id)).status, 'failed');
    const id2 = await run(A);
    assert.equal((await A.req(MSG.RUN_FINISH, { requestId: id2, transcriptVersion: 0, ...FINISH })).error, 'INVALID_INPUT');
    const id3 = await run(A);
    assert.equal((await A.req(MSG.RUN_FINISH, { requestId: id3, transcriptVersion: 0, transcriptUploadId: 'f'.repeat(32), ...FINISH })).error, 'INVALID_INPUT');
    const id4 = await run(A);
    assert.equal((await A.req(MSG.RUN_FINISH, { requestId: id4, transcriptVersion: 0, transcriptUploadId: '../x', ...FINISH })).error, 'INVALID_INPUT');
    assert.equal(await (await env.get(`/rooms/${room.id}/transcript`, b.token)).status, 204); // 아직 대화 원본 없음

    // 성공: 파일이 옮겨지고 임시 파일은 없다. 컨텍스트 크기도 새 원본 기준으로 방송
    const id5 = await run(A);
    const up = await (await env.put(url(id5), a.token, text)).json();
    const stateP = B.next((m) => m.type === MSG.ROOM_STATE);
    const done = await A.ok(MSG.RUN_FINISH, { requestId: id5, transcriptVersion: 0, transcriptUploadId: up.uploadId, ...FINISH });
    assert.deepEqual(done, { newVersion: 1, skippedRepoIds: [] });
    await timeout(stateP);
    assert.equal(await (await env.get(`/rooms/${room.id}/transcript`, b.token)).text(), text);
    assert.equal(uploads().filter((n) => n.includes('transcript')).length, 1); // up 가 아닌 처음 올린 쓰지 않은 업로드만 남는다
    assert.equal(fs.existsSync(path.join(codeDir, `.upload-transcript-${up.uploadId}`)), false);
    // 끝난 요청으로는 올릴 수 없다
    assert.equal((await env.put(url(id5), a.token, 'x')).status, 403);
    await Promise.all([A.close(), B.close()]);
  } finally { await env.close(); }
});

test('약속3: room.state_get 은 멤버에게 상태만(메시지 없이) 준다', async () => {
  const env = await createEnv();
  try {
    const { A, room } = await twoUserRoom(env, 'sg');
    const out = await env.login(await env.signup('sg-o'));
    await A.ok(MSG.CHAT_SEND, { roomId: room.id, text: '안녕' });
    const d = await A.ok(MSG.ROOM_STATE_GET, { roomId: room.id });
    assert.deepEqual(Object.keys(d), ['state']);
    assert.equal(d.state.room.id, room.id);
    assert.equal(d.state.members.length, 2);
    assert.ok('context' in d.state);
    assert.equal((await out.req(MSG.ROOM_STATE_GET, { roomId: room.id })).error, 'FORBIDDEN');
    assert.equal((await A.req(MSG.ROOM_STATE_GET, { roomId: 999999 })).error, 'NOT_FOUND');
    await Promise.all([A.close(), out.close()]);
  } finally { await env.close(); }
});

test('D: 방 이름 100자·사용자 이름 50자·채팅 본문 20만 자 상한', async () => {
  const env = await createEnv();
  try {
    const { A, room } = await twoUserRoom(env, 'lim');
    assert.equal((await A.req(MSG.ROOM_CREATE, { name: '가'.repeat(101) })).error, 'INVALID_INPUT');
    assert.equal((await A.req(MSG.ROOM_RENAME, { roomId: room.id, name: '가'.repeat(101) })).error, 'INVALID_INPUT');
    assert.equal((await A.req(MSG.ROOM_FORK, { roomId: room.id, name: '가'.repeat(101) })).error, 'INVALID_INPUT');
    assert.equal((await A.ok(MSG.ROOM_CREATE, { name: '가'.repeat(100) })).name.length, 100);
    assert.equal((await A.ok(MSG.ROOM_RENAME, { roomId: room.id, name: '나'.repeat(100) })).name.length, 100);
    assert.equal((await A.ok(MSG.ROOM_FORK, { roomId: room.id, name: '다'.repeat(100) })).name.length, 100);
    const r = await fetch(`${env.base}/signup`, { method: 'POST', body: JSON.stringify({ email: 'long@x.com', password: 'password1', name: 'n'.repeat(51) }) });
    assert.deepEqual([r.status, (await r.json()).error], [400, 'INVALID_INPUT']);
    assert.equal((await A.req(MSG.CHAT_SEND, { roomId: room.id, text: 'a'.repeat(200001) })).error, 'INVALID_INPUT');
    assert.equal((await A.req(MSG.CHAT_SEND, { roomId: room.id, text: `@claude ${'a'.repeat(200001)}` })).error, 'INVALID_INPUT');
    assert.equal((await A.ok(MSG.CHAT_SEND, { roomId: room.id, text: 'a'.repeat(200000) })).kind, 'chat');
    await A.close();
  } finally { await env.close(); }
});

test('D: 서버 시작 때 방 폴더의 .tmp-* 를 지우고(사용자 파일은 둔다), 방 갈래 복사에서도 .tmp-* 는 빠진다', async () => {
  const env = await createEnv();
  try {
    const { A, room } = await twoUserRoom(env, 'tmp');
    const dir = env.roomDir(room.id);
    const files = {
      shared: path.join(dir, 'shared', 'sub', '.tmp-0123456789ab'),
      transcript: path.join(dir, '.tmp-ba9876543210'),
      part: path.join(dir, 'code', '.tmp-aaaaaaaaaaaa'),
      userFile: path.join(dir, 'shared', '.tmp-notes'), // 사용자가 만든 파일(우리 임시 이름 형식이 아님)
      real: path.join(dir, 'shared', 'a.md'),
    };
    for (const f of Object.values(files)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'x');
    }
    // 갈래: 임시 파일은 복사하지 않는다
    const fork = await A.ok(MSG.ROOM_FORK, { roomId: room.id, name: '갈래' });
    const forkDir = env.roomDir(fork.id);
    assert.equal(fs.existsSync(path.join(forkDir, 'shared', 'sub', '.tmp-0123456789ab')), false);
    assert.equal(fs.existsSync(path.join(forkDir, '.tmp-ba9876543210')), false);
    assert.equal(fs.existsSync(path.join(forkDir, 'shared', 'a.md')), true);
    assert.equal(fs.existsSync(path.join(forkDir, 'shared', '.tmp-notes')), true);
    await A.close();
    // 서버를 껐다 켜면(같은 DATA_DIR) 지운다
    await env.srv.close();
    const { startServer } = await import('../src/index.js');
    env.srv = await startServer({ port: 0, dataDir: env.dataDir });
    assert.equal(fs.existsSync(files.shared), false);
    assert.equal(fs.existsSync(files.transcript), false);
    assert.equal(fs.existsSync(files.part), false);
    assert.equal(fs.existsSync(files.userFile), true);
    assert.equal(fs.existsSync(files.real), true);
  } finally {
    await env.srv.close();
    fs.rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('약속1: 쓰지 않은 대화 원본 업로드는 묶음 업로드와 같은 규칙으로 지워진다(1시간 지난 것·서버 시작 때)', async () => {
  const { createFileStore } = await import('../src/files.js');
  const { Readable } = await import('node:stream');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-tup-'));
  try {
    const files = createFileStore(dir);
    const { uploadId } = await files.receiveTranscript(1, Readable.from([Buffer.from('abc')]));
    const f = path.join(dir, 'rooms', '1', 'code', `.upload-transcript-${uploadId}`);
    assert.equal(files.hasTranscriptUpload(1, uploadId), true);
    assert.equal(files.hasTranscriptUpload(2, uploadId), false); // 다른 방
    files.purgeOldUploads(1);
    assert.equal(fs.existsSync(f), true); // 아직 새 것
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(f, old, old);
    files.purgeOldUploads(1);
    assert.equal(fs.existsSync(f), false);
    const second = await files.receiveTranscript(1, Readable.from([Buffer.from('def')]));
    await sleep(20); // 방금 만든 파일의 mtime 이 현재 시각보다 미세하게 앞서 있지 않게
    files.purgeAllUploads();
    assert.equal(files.hasTranscriptUpload(1, second.uploadId), false);
    // 상한 초과는 TRANSCRIPT_TOO_BIG 이고 임시 파일이 없다
    const small = createFileStore(dir, { maxTranscript: 2 });
    await assert.rejects(small.receiveTranscript(1, Readable.from([Buffer.from('abc')])), { message: 'TRANSCRIPT_TOO_BIG' });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'rooms', '1', 'code')), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

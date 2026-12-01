// 성능 점검 서-2·4·5·6·7·8·S4 후속: 큰 방이 서버를 멈추지 않는 구조(묶음 처리·스트림·비동기)가 동작과 함께 유지되는지
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { once } from 'node:events';
import { MSG } from '@baton/shared/protocol.js';
import { openDb } from '../src/db.js';
import { createFileStore } from '../src/files.js';
import { contextFromTail, contextFromTranscript } from '../src/context.js';
import * as R from '../src/rooms.js';
import { addUser } from './helpers.js';
import { createEnv, sleep, timeout } from './env.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'baton-perf-'));
const b64 = (s) => Buffer.from(s).toString('base64');

// 서-8: 대화 원본 끝부분만 읽어도 전체를 읽은 결과와 같다
test('서-8 contextFromTail: 전체 읽기와 같은 결과, 끝 256KB 에 답이 없으면 더 앞을 읽고, 잘린 첫 줄·멀티바이트는 버린다', () => {
  const dir = tmp();
  try {
    const store = createFileStore(dir);
    const usage = (n) => JSON.stringify({ type: 'assistant', message: { model: 'm', usage: { input_tokens: n, output_tokens: 1 } } });
    const filler = JSON.stringify({ type: 'user', text: '한글'.repeat(500) });
    const write = (lines) => store.writeTranscript(1, lines.join('\n') + '\n');
    const full = () => contextFromTranscript(store.readTranscript(1));
    const tail = (first) => contextFromTail((n) => store.readTranscriptTail(1, n), first);

    assert.equal(tail(), null); // 원본 없음
    // 답이 앞쪽에만 있고 뒤에 채움 줄이 아주 많다 → 꼬리 창(1KB)을 4배씩 늘려 찾는다
    write([usage(7), ...Array(400).fill(filler)]);
    assert.deepEqual(tail(1024), { tokens: 8, model: 'm' });
    assert.deepEqual(tail(1024), full());
    // 압축 표시
    write([usage(7), ...Array(50).fill(filler), JSON.stringify({ type: 'system', subtype: 'compact_boundary' }), filler]);
    assert.deepEqual(tail(1024), { tokens: 0, model: null, compacted: true });
    // 답이 하나도 없으면 전체를 읽은 뒤 null
    write(Array(50).fill(filler));
    assert.equal(tail(1024), null);
    // 마지막 줄만 있어도(창이 줄 한가운데에서 시작해도) 맞다
    write([filler, usage(3)]);
    for (const w of [1, 5, 50, 300, 100000]) assert.deepEqual(tail(w), { tokens: 4, model: 'm' }, `창 ${w}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 서-4: 대화 원본 GET 은 content-length 와 같은 바디를 스트림으로 보낸다
test('서-4 GET transcript: 스트림, content-length = 바이트 수, 원본 없으면 204', async () => {
  const env = await createEnv();
  try {
    const a = await env.signup('t4');
    const A = await env.login(a);
    const room = await A.ok(MSG.ROOM_CREATE, { name: '방' });
    assert.equal((await env.get(`/rooms/${room.id}/transcript`, a.token)).status, 204);
    const text = ('{"t":"한글 줄"}\n').repeat(20000); // ~400KB, 멀티바이트
    fs.mkdirSync(env.roomDir(room.id), { recursive: true });
    fs.writeFileSync(path.join(env.roomDir(room.id), 'transcript.jsonl'), text);
    const r = await env.get(`/rooms/${room.id}/transcript`, a.token);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(Number(r.headers.get('content-length')), Buffer.byteLength(text));
    assert.equal(await r.text(), text);
    await A.close();
  } finally { await env.close(); }
});

// 서-5: 공유 파일 sha 가 서버를 다시 켠 뒤에도 남고, 크기·시각이 어긋나면 다시 계산된다
test('서-5 manifest: 비동기 계산, DB 에 남아 새 저장소(재시작)에서도 다시 읽지 않고, 시각이 바뀌면 다시 계산', async () => {
  const dir = tmp();
  const db = openDb(path.join(dir, 'rooms.db'));
  try {
    const s1 = createFileStore(dir, { db });
    s1.applyShared(1, [{ path: 'a.md', contentBase64: b64('v1') }, { path: 'sub/b.md', contentBase64: b64('bb') }]);
    const file = path.join(dir, 'rooms', '1', 'shared', 'a.md');
    fs.utimesSync(file, 1700000000, 1700000000); // 정수 초로 맞춰 두면 같은 시각을 다시 만들 수 있다
    const m1 = await s1.manifest(1);
    assert.deepEqual(m1.map((m) => m.path), ['a.md', 'sub/b.md']);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM file_hashes').get().c, 2);

    // 같은 크기·같은 시각으로 내용만 바꿔도(캐시가 맞다고 믿는 조건) 저장된 sha 를 쓴다 = 다시 읽지 않았다
    fs.writeFileSync(file, 'v2');
    fs.utimesSync(file, 1700000000, 1700000000);
    const s2 = createFileStore(dir, { db }); // 재시작: 메모리 캐시는 비어 있다
    assert.deepEqual(await s2.manifest(1), m1);

    // 시각이 다르면 다시 계산한다
    fs.utimesSync(file, 1700000000, 1700000005);
    const m3 = await s2.manifest(1);
    assert.notEqual(m3[0].sha256, m1[0].sha256);
    // 같은 파일을 동시에 불러도 같은 값
    assert.deepEqual(await Promise.all([s2.manifest(1), s2.manifest(1)]), [m3, m3]);
    // 방을 지우면 그 방의 캐시 행도 사라진다
    await s2.removeRoom(1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM file_hashes').get().c, 0);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// 서-7
test('서-7 request_id 인덱스: [다시 보내기]의 옛 이벤트 삭제가 인덱스를 탄다', () => {
  const db = openDb(':memory:');
  const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM messages WHERE room_id = ? AND id > ? AND kind = 'claude_event' AND request_id = ?").all(1, 1, 1);
  assert.match(plan.map((r) => r.detail).join('\n'), /messages_request_id/);
});

// 서-2
function forkSetup(n) {
  const db = openDb(':memory:');
  const [a, b] = [addUser(db, 'a@x.com', 'a').user.id, addUser(db, 'b@x.com', 'b').user.id];
  const room = R.createRoom(db, a, { name: '원래' });
  R.joinRoom(db, b, { inviteCode: room.inviteCode });
  const ins = db.prepare("INSERT INTO messages (room_id, user_id, kind, body, status, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)");
  db.exec('BEGIN');
  for (let i = 0; i < n; i++) {
    const rid = Number(ins.run(room.id, a, 'claude_request', `q${i}`, 'done', null).lastInsertRowid);
    ins.run(room.id, a, 'claude_event', `e${i}`, null, rid);
  }
  db.exec('COMMIT');
  return { db, a, b, room };
}

test('서-2 fork: 묶음 사이에 이벤트 루프를 양보하고, 끝나기 전엔 새 방이 멤버에게 안 보이며, 결과는 같다', async () => {
  const { db, a, b, room } = forkSetup(500); // 메시지 1,000행
  let ticks = 0;
  let running = true;
  (function spin() { if (running) { ticks++; setImmediate(spin); } })(); // 서버가 막히면 이 카운터가 안 돈다
  let hiddenOk = false;
  const f = await R.forkRoom(db, a, room.id, {
    name: '갈래', batch: 100,
    copyFiles: async (id) => {
      hiddenOk = R.listRooms(db, a).every((r) => r.id !== id) && R.listRooms(db, b).every((r) => r.id !== id)
        && (() => { try { R.joinPublicRoom(db, b, id); return false; } catch (e) { return e.message === 'FORBIDDEN'; } })();
      await sleep(1);
    },
  });
  running = false;
  assert.equal(hiddenOk, true, '복사 중에는 새 방이 목록·공개 참가에 안 보인다');
  assert.ok(ticks >= 5, `묶음 사이에 다른 일이 돈다(${ticks}회)`);
  assert.deepEqual(R.listRooms(db, b).map((r) => r.id).sort(), [room.id, f.id]);
  assert.equal(f.isPublic, true);
  const rows = db.prepare('SELECT body, request_id, id FROM messages WHERE room_id = ? ORDER BY id').all(f.id);
  assert.equal(rows.length, 1001); // 1,000 + 안내 1
  const q0 = rows[0];
  assert.deepEqual([q0.body, rows[1].body, rows[1].request_id], ['q0', 'e0', q0.id]); // 부모를 새 id 로
  assert.equal(rows.at(-1).body, '원래 방에서 갈라졌어요');
});

test('서-2 fork: 복사 중 원래 방의 세션·버전이 바뀌면 파일을 다시 복사하고 최신 값을 쓴다 / 원래 방이 지워지면 실패하고 새 방이 안 남는다', async () => {
  const { db, a, room } = forkSetup(3);
  let calls = 0;
  const f = await R.forkRoom(db, a, room.id, {
    name: '갈래', copyFiles: () => {
      if (++calls === 1) db.prepare("UPDATE rooms SET claude_session_id = 'S2', transcript_version = 9 WHERE id = ?").run(room.id);
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual([f.claudeSessionId, f.transcriptVersion], ['S2', 9]);
  assert.equal(db.prepare('SELECT fork_pending FROM rooms WHERE id = ?').get(f.id).fork_pending, 1);

  const before = db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c;
  await assert.rejects(R.forkRoom(db, a, room.id, { name: 'x', copyFiles: () => db.prepare('DELETE FROM rooms WHERE id = ?').run(room.id) }), { message: 'NOT_FOUND' });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c, before - 1); // 원래 방만 사라짐
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM rooms WHERE name = ?').get('x').c, 0);
});

test('서-2 fork: 파일 복사는 비동기, 임시 파일은 빠지고 조각은 새 레포 id 로', async () => {
  const dir = tmp();
  try {
    const store = createFileStore(dir);
    store.writeTranscript(1, 't');
    store.applyShared(1, [{ path: 'a.md', contentBase64: b64('a') }]);
    fs.writeFileSync(path.join(dir, 'rooms', '1', 'shared', '.tmp-0123456789ab'), 'x');
    fs.mkdirSync(path.join(dir, 'rooms', '1', 'code'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'rooms', '1', 'code', '5-1.bundle'), 'bundle');
    await store.copyRoom(1, 2);
    await store.copyParts(1, 5, 2, 9);
    await store.copyRoom(77, 3); // 없는 방은 건너뜀
    assert.equal(store.readTranscript(2), 't');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'rooms', '2', 'shared')), ['a.md']);
    assert.equal(fs.readFileSync(path.join(dir, 'rooms', '2', 'code', '9-1.bundle'), 'utf8'), 'bundle');
    assert.equal(fs.existsSync(path.join(dir, 'rooms', '3')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('서-2 fork: 실패(원래 방 사라짐 NOT_FOUND·계속 바뀜 INTERNAL)하면 새 방 폴더도 지운다', async () => {
  const dir = tmp();
  try {
    const store = createFileStore(dir);
    for (const fail of ['NOT_FOUND', 'INTERNAL']) {
      const { db, a, room } = forkSetup(1);
      store.writeTranscript(room.id, 't');
      let newId;
      await assert.rejects(R.forkRoom(db, a, room.id, {
        name: 'x',
        copyFiles: async (id) => {
          newId = id;
          await store.copyRoom(room.id, id);
          if (fail === 'NOT_FOUND') db.prepare('DELETE FROM rooms WHERE id = ?').run(room.id);
          else db.prepare('UPDATE rooms SET transcript_version = transcript_version + 1 WHERE id = ?').run(room.id);
        },
        removeFiles: (id) => store.removeRoom(id),
      }), { message: fail });
      assert.equal(fs.existsSync(path.join(dir, 'rooms', String(newId))), false, `${fail}: 새 방 폴더가 남지 않는다`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('서-2 fork: 파일 복사 중 원래 방 코드 체인이 바뀌면 다시 복사하고, 코드 행은 마지막 복사와 같은 시점 것', async () => {
  const { db, a, room } = forkSetup(1);
  const repo = R.setRepo(db, room.id, { remoteUrl: 'u1', baseBranch: 'main' }).repo;
  const s = (c) => c.repeat(40);
  db.prepare('INSERT INTO code_states VALUES (?, ?, ?, 4, ?, 5)').run(repo.id, s('1'), s('8'), a);
  db.prepare('INSERT INTO code_parts VALUES (?, 1, NULL, ?, ?, 4, 5)').run(repo.id, s('8'), s('1'));
  let calls = 0;
  const f = await R.forkRoom(db, a, room.id, {
    name: '갈래',
    copyFiles: () => {
      if (++calls > 1) return;
      // 복사 중 RUN_FINISH 가 조각 2를 붙였다
      db.prepare('INSERT INTO code_parts VALUES (?, 2, ?, ?, ?, 5, 6)').run(repo.id, s('8'), s('2'), s('1'));
      db.prepare('UPDATE code_states SET snapshot = ?, size = 9 WHERE repo_id = ?').run(s('2'), repo.id);
    },
  });
  assert.equal(calls, 2, '파일을 다시 복사한다');
  const [nr] = R.getRoomState(db, a, f.id).repos;
  assert.deepEqual(R.listCodeParts(db, nr.id).map((p) => p.seq), [1, 2]);
  assert.equal(nr.code.snapshot, s('2'));
});

test('서-2 fork: 채팅 복사 중 실행이 끝나 대화 원본 버전이 바뀌면 끝난 요청·답도 새 방에 들어간다', async () => {
  const { db, a, room } = forkSetup(2);
  const ins = db.prepare('INSERT INTO messages (room_id, user_id, kind, body, status, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)');
  const run = Number(ins.run(room.id, a, 'claude_request', '도는 중', 'running', null).lastInsertRowid);
  ins.run(room.id, a, 'chat', '그 사이 채팅', null, null);
  setImmediate(() => { // 첫 묶음 복사 직후(forkRoom 의 첫 양보보다 먼저 줄 선) 실행이 끝난다
    db.prepare("UPDATE messages SET status = 'done' WHERE id = ?").run(run);
    ins.run(room.id, a, 'claude_event', '답', null, run);
    db.prepare('UPDATE rooms SET transcript_version = transcript_version + 1 WHERE id = ?').run(room.id);
  });
  const f = await R.forkRoom(db, a, room.id, { name: '갈래', batch: 5 });
  assert.equal(f.transcriptVersion, 1);
  const bodies = db.prepare('SELECT body FROM messages WHERE room_id = ? ORDER BY id').all(f.id).map((m) => m.body);
  assert.ok(bodies.includes('도는 중') && bodies.includes('답'), `끝난 요청·답이 있다: ${bodies}`);
  assert.equal(bodies.filter((b) => b === '그 사이 채팅').length, 1, '이미 옮긴 글은 다시 넣지 않는다');
});

// 서-6
test('서-6 deleteRoom: 멤버를 먼저 빼 안 보이게 하고 메시지를 묶음으로 지우며 그 사이 이벤트 루프를 양보한다', async () => {
  const { db, a, b, room } = forkSetup(500);
  db.prepare("INSERT INTO messages (room_id, user_id, kind, body, status, created_at) VALUES (?, ?, 'claude_request', 'run', 'running', 1)").run(room.id, a);
  let ticks = 0;
  let running = true;
  (function spin() { if (running) { ticks++; setImmediate(spin); } })(); // 서버가 막히면 이 카운터가 안 돈다
  let atHidden;
  await R.deleteRoom(db, a, room.id, {
    batch: 100,
    afterHidden: () => {
      atHidden = {
        listed: R.listRooms(db, b).some((r) => r.id === room.id),
        msgs: db.prepare('SELECT COUNT(*) AS c FROM messages WHERE room_id = ?').get(room.id).c,
        running: db.prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND status = 'running'").get(room.id).c,
      };
    },
  });
  running = false;
  assert.deepEqual(atHidden, { listed: false, msgs: 1000, running: 0 }); // 방은 이미 안 보이고, 대기열이 쓸 진행 중 요청은 없다
  assert.ok(ticks >= 5, `묶음 사이에 다른 일이 돈다(${ticks}회)`);
  for (const t of ['rooms', 'room_members', 'messages']) assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c, 0, t);
  await assert.rejects(R.deleteRoom(db, a, room.id), { message: 'NOT_FOUND' });
});

test('서-6 removeRoom: 폴더 이름부터 바꿔 즉시 비우고 뒤에서 지운다, 지우다 죽은 .trash-* 는 시작 때 지운다', async () => {
  const dir = tmp();
  try {
    const store = createFileStore(dir);
    store.writeTranscript(1, 't');
    store.applyShared(1, [{ path: 'a/b.md', contentBase64: b64('x') }]);
    const p = store.removeRoom(1);
    assert.equal(fs.existsSync(path.join(dir, 'rooms', '1')), false); // await 전에 이미 방 경로가 비었다(이름만 바꿈)
    assert.equal(fs.readdirSync(path.join(dir, 'rooms')).length, 1); // 지우는 중인 .trash-*
    await p;
    assert.deepEqual(fs.readdirSync(path.join(dir, 'rooms')), []);
    fs.mkdirSync(path.join(dir, 'rooms', '.trash-9-aa', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'rooms', '.trash-9-aa', 'shared', 'f'), 'x');
    store.purgeAllTmp();
    assert.deepEqual(fs.readdirSync(path.join(dir, 'rooms')), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('서-6 방 삭제·갈라내기는 웹소켓으로도 끝까지 동작한다(폴더 포함)', async () => {
  const env = await createEnv();
  try {
    const a = await env.signup('w6a');
    const A = await env.login(a);
    const room = await A.ok(MSG.ROOM_CREATE, { name: '방' });
    fs.mkdirSync(path.join(env.roomDir(room.id), 'shared'), { recursive: true });
    fs.writeFileSync(path.join(env.roomDir(room.id), 'shared', 'a.md'), 'a');
    const fork = await A.ok(MSG.ROOM_FORK, { roomId: room.id, name: '갈래' });
    assert.equal(fs.readFileSync(path.join(env.roomDir(fork.id), 'shared', 'a.md'), 'utf8'), 'a');
    const gone = A.next((m) => m.type === MSG.ROOM_DELETE && m.roomId === room.id);
    await A.ok(MSG.ROOM_DELETE, { roomId: room.id });
    await timeout(gone);
    assert.equal(fs.existsSync(env.roomDir(room.id)), false);
    assert.deepEqual(fs.readdirSync(path.join(env.dataDir, 'rooms')).filter((n) => n.startsWith('.trash-')), []);
    assert.equal(fs.existsSync(env.roomDir(fork.id)), true);
    await A.close();
  } finally { await env.close(); }
});

// 서-S4
test('서-S4: 인증 없이 붙어만 있으면 시간 뒤 끊기고, 인증 전 큰 메시지는 파싱 없이 끊기고, 인증한 연결은 유지된다', async () => {
  const env = await createEnv({ authTimeoutMs: 150 });
  try {
    const idle = new WebSocket(`ws://localhost:${env.srv.port}/ws`);
    await once(idle, 'open');
    const idleClosed = once(idle, 'close');

    const big = new WebSocket(`ws://localhost:${env.srv.port}/ws`);
    await once(big, 'open');
    big.send(JSON.stringify({ type: 'x', pad: 'a'.repeat(20 * 1024) }));
    const [code] = await timeout(once(big, 'close'));
    assert.equal(code, 1009);

    // 아주 큰 메시지(30MB)는 다 받기 전에 끊는다(서버가 메모리에 모으지 않음)
    const huge = new WebSocket(`ws://localhost:${env.srv.port}/ws`);
    await once(huge, 'open');
    huge.on('error', () => {});
    huge.send(Buffer.alloc(30 * 1024 * 1024, 0x61));
    const [hugeCode] = await timeout(once(huge, 'close'));
    assert.equal(hugeCode, 1006, '다 받은 뒤의 1009 가 아니라 받는 중에 끊었다');

    const a = await env.signup('s4');
    const A = await env.login(a);
    await timeout(idleClosed);
    await sleep(300); // 인증 제한 시간(150ms)보다 오래 있어도
    assert.equal(A.closed, false);
    assert.equal((await A.req(MSG.ROOM_LIST)).ok, true);
    await A.close();
  } finally { await env.close(); }
});

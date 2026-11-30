import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { MSG } from '@baton/shared/protocol.js';
import { startServer } from '../src/index.js';

// 공유 파일 업로드·받기(HTTP 스트림). 업로드 상한을 4096 으로 낮춰 둔 서버
let srv;
let dataDir;
const base = () => `http://localhost:${srv.port}`;
const sha = (b) => createHash('sha256').update(b).digest('hex');

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-shared-upload-'));
  srv = await startServer({ port: 0, dataDir, maxShared: 4096 });
});
after(async () => {
  await srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const signup = async (n) => (await (await fetch(`${base()}/signup`, { method: 'POST', body: JSON.stringify({ email: `${n}@x.com`, password: 'password1', name: n }) })).json());

// 웹소켓: 요청·응답과 받은 알림 목록
async function login(token) {
  const ws = new WebSocket(`ws://localhost:${srv.port}/ws`);
  const pushes = [];
  const waits = new Map();
  let id = 1;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'reply') waits.get(m.replyTo)?.(m); else pushes.push(m);
  });
  await once(ws, 'open');
  const req = (type, payload = {}) => new Promise((resolve) => { const i = id++; waits.set(i, resolve); ws.send(JSON.stringify({ type, id: i, ...payload })); });
  assert.equal((await req(MSG.AUTH, { token })).ok, true);
  return { req, pushes, close: () => ws.close() };
}

const until = async (cond, ms = 3000) => {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('timeout');
};

const put = (token, roomId, p, body, { baseSha = '', force = false } = {}) => fetch(
  `${base()}/rooms/${roomId}/shared-upload?path=${encodeURIComponent(p)}&baseSha=${baseSha}${force ? '&force=1' : ''}`,
  { method: 'PUT', body, headers: token ? { authorization: `Bearer ${token}` } : {} },
);
const sharedDir = (roomId) => path.join(dataDir, 'rooms', String(roomId), 'shared');
const leftovers = (roomId) => (fs.existsSync(sharedDir(roomId)) ? fs.readdirSync(sharedDir(roomId), { recursive: true }).filter((n) => path.basename(n).startsWith('.tmp-')) : []);

test('shared-upload: 멤버만, 경로 탈출 거부, 충돌·같은 내용 무시·force, 적용될 때만 SHARED_CHANGED 방송, 받기는 같은 바이트', async () => {
  const [a, b, c] = [await signup('su-a'), await signup('su-b'), await signup('su-c')];
  const A = await login(a.token);
  const B = await login(b.token);
  const room = (await A.req(MSG.ROOM_CREATE, { name: '방' })).data;
  await B.req(MSG.ROOM_JOIN, { inviteCode: room.inviteCode });
  const changes = (X) => X.pushes.filter((m) => m.type === MSG.SHARED_CHANGED).length;

  const v1 = randomBytes(3000);
  let r = await put(a.token, room.id, 'outputs/sub/a.bin', v1);
  assert.deepEqual([r.status, await r.json()], [200, { applied: true, conflict: false }]);
  await until(() => changes(B) === 1);
  assert.equal(changes(A), 1); // 올린 본인도 받는다(SHARED_PUT 과 같다)

  // 받기: 같은 바이트, content-length
  const got = await fetch(`${base()}/rooms/${room.id}/shared?path=outputs/sub/a.bin`, { headers: { authorization: `Bearer ${b.token}` } });
  assert.equal(got.headers.get('content-length'), '3000');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), v1);
  // 목록의 sha 는 방금 올린 내용(캐시에 넣은 값이어도 맞아야 한다)
  const manifest = await (await fetch(`${base()}/rooms/${room.id}/shared-manifest`, { headers: { authorization: `Bearer ${b.token}` } })).json();
  assert.deepEqual(manifest, [{ path: 'outputs/sub/a.bin', sha256: sha(v1) }]);

  // 같은 내용을 또 올리면 아무 일도 없다(충돌도 방송도 없음)
  r = await put(a.token, room.id, 'outputs/sub/a.bin', v1);
  assert.deepEqual(await r.json(), { applied: false, conflict: false });
  // 기준이 낡았으면(새 파일 기준 '' 인데 이미 있음) 충돌, 파일은 그대로
  const v2 = randomBytes(100);
  r = await put(b.token, room.id, 'outputs/sub/a.bin', v2);
  assert.deepEqual(await r.json(), { applied: false, conflict: true });
  assert.deepEqual(fs.readFileSync(path.join(sharedDir(room.id), 'outputs/sub/a.bin')), v1);
  // 기준이 맞으면 적용, force 면 기준이 달라도 적용
  r = await put(b.token, room.id, 'outputs/sub/a.bin', v2, { baseSha: sha(v1) });
  assert.deepEqual(await r.json(), { applied: true, conflict: false });
  const v3 = randomBytes(50);
  r = await put(b.token, room.id, 'outputs/sub/a.bin', v3, { baseSha: 'stale', force: true });
  assert.deepEqual(await r.json(), { applied: true, conflict: false });
  assert.deepEqual(fs.readFileSync(path.join(sharedDir(room.id), 'outputs/sub/a.bin')), v3);
  await until(() => changes(A) === 3);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(changes(A), 3); // 무시·충돌은 방송하지 않았다(1 + 적용 2)

  // 멤버가 아니거나 토큰이 없거나 없는 방
  assert.equal((await put(c.token, room.id, 'x.bin', 'x')).status, 403);
  assert.equal((await put(null, room.id, 'x.bin', 'x')).status, 401);
  assert.equal((await put(a.token, 9999, 'x.bin', 'x')).status, 404);
  // 경로 탈출·절대 경로·빈 경로
  for (const p of ['../x', 'a/../../x', '/etc/x', '']) {
    r = await put(a.token, room.id, p, 'x');
    assert.deepEqual([r.status, (await r.json()).error], [400, 'BAD_PATH'], p);
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'rooms', String(room.id), 'x')), false);
  assert.deepEqual(leftovers(room.id), []);
  // 받기: 없는 파일·폴더는 404
  for (const p of ['nope.bin', 'outputs']) {
    assert.equal((await fetch(`${base()}/rooms/${room.id}/shared?path=${p}`, { headers: { authorization: `Bearer ${a.token}` } })).status, 404);
  }
  A.close(); B.close();
});

test('shared-upload: 상한(4096)을 넘으면 413(Content-Length 로도, 모르고 흘려 보내도), 임시 파일은 남지 않는다', async () => {
  const a = await signup('su-big');
  const A = await login(a.token);
  const room = (await A.req(MSG.ROOM_CREATE, { name: '큰방' })).data;
  let r = await put(a.token, room.id, 'big.bin', randomBytes(5000));
  assert.deepEqual([r.status, (await r.json()).error], [413, 'FILE_TOO_LARGE']);
  // 딱 상한은 된다
  r = await put(a.token, room.id, 'edge.bin', randomBytes(4096));
  assert.equal(r.status, 200);

  // Content-Length 없이(chunked) 상한을 넘겨 보낸다
  const status = await new Promise((resolve, reject) => {
    const q = http.request(`${base()}/rooms/${room.id}/shared-upload?path=chunked.bin&baseSha=`, { method: 'PUT', headers: { authorization: `Bearer ${a.token}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    q.on('error', reject);
    for (let i = 0; i < 4; i++) q.write(randomBytes(2000));
    q.end();
  });
  assert.equal(status, 413);
  assert.equal(fs.existsSync(path.join(sharedDir(room.id), 'chunked.bin')), false);
  await until(() => leftovers(room.id).length === 0);
  A.close();
});

test('shared-upload: 올리다 끊기면 임시 파일을 지우고 파일은 생기지 않는다', async () => {
  const a = await signup('su-cut');
  const A = await login(a.token);
  const room = (await A.req(MSG.ROOM_CREATE, { name: '끊김' })).data;
  const q = http.request(`${base()}/rooms/${room.id}/shared-upload?path=cut.bin&baseSha=`, { method: 'PUT', headers: { authorization: `Bearer ${a.token}`, 'content-length': '3000' } });
  q.on('error', () => {});
  q.write(randomBytes(1000));
  await until(() => leftovers(room.id).length === 1); // 임시 파일이 생겼다
  q.destroy();
  await until(() => leftovers(room.id).length === 0);
  assert.equal(fs.existsSync(path.join(sharedDir(room.id), 'cut.bin')), false);
  A.close();
});

test('shared GET: 여러 조각(수 MB)도 같은 바이트', async () => {
  const a = await signup('su-get');
  const A = await login(a.token);
  const room = (await A.req(MSG.ROOM_CREATE, { name: '받기' })).data;
  const data = randomBytes(5 * 1024 * 1024 + 7);
  fs.mkdirSync(sharedDir(room.id), { recursive: true });
  fs.writeFileSync(path.join(sharedDir(room.id), 'big.bin'), data);
  const res = await fetch(`${base()}/rooms/${room.id}/shared?path=big.bin`, { headers: { authorization: `Bearer ${a.token}` } });
  assert.equal(res.headers.get('content-length'), String(data.length));
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);
  A.close();
});

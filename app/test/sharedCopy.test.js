import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server/src/index.js';
import { MSG } from '@baton/shared/protocol.js';
import { createServerClient, signup as httpSignup } from '../main/serverClient.js';

// 서버 1대 + 맥 여러 대(코어 프로세스, 각자 BATON_HOME·가짜 claude)로 공유 사본 흐름을 끝까지 돌려 본다
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fx = path.join(appDir, 'test', 'fixtures');
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.chmodSync(path.join(fx, 'fake-claude.mjs'), 0o755);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-e2e-'));
const procs = [];
let server;
after(async () => {
  bots.forEach((c) => c.close());
  await Promise.all(procs.map((p) => new Promise((resolve) => { if (p.exitCode !== null) return resolve(); p.once('exit', resolve); p.kill(); })));
  await server?.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`시간 초과: ${what}`);
    await sleep(50);
  }
}

// 레포는 방 도구(room.repo_set)로만 만들어진다. 방 멤버인 스크립트 클라이언트가 @claude 요청을 받아 같은 메시지를 보낸다
const bots = new Map();
async function botRepo(serverUrl, { id: roomId, inviteCode }, type, payload) {
  if (!bots.has(serverUrl)) {
    const { token } = await httpSignup(serverUrl, { email: 'bot@x.com', password: 'password1', name: 'bot' });
    const client = createServerClient({ serverUrl, token });
    client.joined = new Set();
    bots.set(serverUrl, client);
  }
  const bot = bots.get(serverUrl);
  await until(() => bot.connected, '봇 연결');
  if (!bot.joined.has(roomId)) { await bot.request(MSG.ROOM_JOIN, { inviteCode }); bot.joined.add(roomId); }
  const started = new Promise((resolve) => { const off = bot.on(MSG.RUN_START, (m) => { off(); resolve(m.runStart); }); });
  await bot.request(MSG.CHAT_SEND, { roomId, text: '@claude 레포' });
  const { requestId } = await started;
  const repo = await bot.request(type, { requestId, ...payload });
  await bot.request(MSG.RUN_FAIL, { requestId, reason: 'TEST' }); // 방의 다음 요청이 막히지 않게 끝낸다
  return repo;
}
const setRoomRepo = (serverUrl, room, payload) => botRepo(serverUrl, room, MSG.ROOM_REPO_SET, payload);
const removeRoomRepo = (serverUrl, room, repoId) => botRepo(serverUrl, room, MSG.ROOM_REPO_REMOVE, { repoId });

// 코어를 띄우고 call(핸들러 호출)·events(화면으로 가는 알림)를 돌려준다.
// localRepos: 이 맥에서 찾은 레포 목록(원본 자동 연결 대상) — 미리 설정 파일에 넣어 둔다
function mac(label, seqFiles, extraEnv = {}, localRepos = []) {
  const home = path.join(tmp, `${label}-home`);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ serverUrl: null, token: null, rooms: {}, repoIndex: { scannedAt: Date.now(), repos: localRepos } }));
  const child = spawn(process.execPath, ['main/core.js'], {
    cwd: appDir,
    env: {
      ...process.env, BATON_HOME: home, BATON_NO_BACKGROUND: '1', CLAUDE_CONFIG_DIR: path.join(tmp, `${label}-claude`),
      CLAUDE_BIN: path.join(fx, 'fake-claude.mjs'), FAKE_STREAM: path.join(fx, 'stream-ok.jsonl'), FAKE_TRANSCRIPT: 'x',
      FAKE_REPO_WRITE_SEQ: JSON.stringify(seqFiles), FAKE_SEQ_FILE: path.join(tmp, `${label}-seq`), ...extraEnv,
    },
  });
  procs.push(child);
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const l of parts) { try { lines.push(JSON.parse(l)); } catch { /* 로그 줄 */ } }
  });
  child.stderr.on('data', () => {});
  let id = 0;
  const call = async (name, args = {}) => {
    const mine = ++id;
    child.stdin.write(`${JSON.stringify({ id: mine, call: name, args })}\n`);
    const m = await until(() => lines.find((x) => x.id === mine), `응답 ${name}`);
    if (!m.ok) throw new Error(`${name}: ${m.error}`);
    return m.data;
  };
  const events = (type) => lines.filter((x) => x.event === 'rooms:event' && x.payload?.type === type).map((x) => x.payload);
  const localCode = () => lines.filter((x) => x.event === 'rooms:event' && x.payload?.type === 'local.code').map((x) => x.payload);
  const m = { label, home, call, localCode, events, token: null, wt: null, src: null };
  m.token = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).token;
  m.config = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  return m;
}

test('두 맥: A 의 실행이 올린 변경이 B 사본에 알림으로 맞춰지고, B 의 실행은 그 위의 증분을 올린다. 사본이 없는 맥은 자동으로 받는다', { timeout: 120000 }, async () => {
  // 원격(bare) + 서버
  const bare = path.join(tmp, 'r.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), 'r\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-q', '-m', 'init');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(seed, 'remote', 'add', 'origin', bare);
  g(seed, 'push', '-q', 'origin', 'main');
  server = await startServer({ port: 0, dataDir: path.join(tmp, 'data'), commit: null });
  const serverUrl = `http://localhost:${server.port}`;

  // A·B 는 이 레포의 원본을 이미 가지고 있고(자동 연결 대상), C 는 없다
  const cloneOf = (label) => {
    const dir = path.join(tmp, `${label}-clone`);
    g(tmp, 'clone', '-q', bare, dir);
    return [{ path: dir, name: 'r', remoteUrl: bare }];
  };
  const A = mac('A', ['a0.txt'], {}, cloneOf('A'));
  const B = mac('B', ['b0.txt', 'b1.txt'], {}, cloneOf('B'));
  const C = mac('C', ['c0.txt']);
  for (const [m, name] of [[A, 'a'], [B, 'b'], [C, 'c']]) await m.call('signup', { serverUrl, email: `${name}@x.com`, password: 'password1', name });
  const room = await A.call('createRoom', { name: '공유 사본' });
  await B.call('joinRoom', { inviteCode: room.inviteCode });
  await C.call('joinRoom', { inviteCode: room.inviteCode });
  const roomId = room.id;
  const repo = await setRoomRepo(serverUrl, room, { name: 'r', remoteUrl: bare, baseBranch: 'main' });
  for (const m of [A, B]) {
    const clone = path.join(tmp, `${m.label}-clone`);
    await m.call('openRoom', { roomId }); // 같은 원격의 원본을 찾아 자동으로 잇는다
    assert.equal(m.config().rooms[roomId].repos[repo.id], clone);
    m.src = clone;
    m.wt = path.join(m.home, String(roomId), 'repos', `${repo.id}-r`);
  }
  C.wt = path.join(C.home, String(roomId), 'repos', `${repo.id}-r`);
  await C.call('openRoom', { roomId }); // C 는 레포를 연결하지 않는다
  // 레포가 생기면 원본이 있는 맥은 뒤에서 사본을 미리 준비한다
  for (const m of [A, B]) await until(() => fs.existsSync(path.join(m.wt, 'README.md')), `${m.label} 사본 미리 준비`);
  // 레포 카드가 쓰는 값만 온다
  await until(async () => !(await A.call('checkRepos', { roomId })).results[0].cloning, '준비 끝');
  assert.deepEqual((await A.call('checkRepos', { roomId })).results, [{ repoId: repo.id, localPath: A.src, worktreePath: A.wt, worktreeExists: true }]);
  assert.deepEqual((await C.call('checkRepos', { roomId })).results, [{ repoId: repo.id, localPath: null, worktreePath: C.wt, worktreeExists: false, block: 'MISSING' }]);

  const chat = (m, text) => m.call('sendMessage', { roomId, text });
  const parts = async () => (await (await fetch(`${serverUrl}/rooms/${roomId}/code/${repo.id}`, { headers: { authorization: `Bearer ${A.token()}` } })).json()).parts;
  const waitParts = (n) => until(async () => (await parts()).length === n && parts(), `조각 ${n}개`);
  const lastApplied = (m) => m.config().rooms[roomId]?.code?.[repo.id];

  // 1) B 가 실행: 사본이 처음 생기고 조각 1개
  await chat(B, '@claude b0 만들어줘');
  const p1 = await waitParts(1);
  assert.equal(p1[0].prevSnapshot, null);
  assert.equal(fs.readFileSync(path.join(B.wt, 'b0.txt'), 'utf8'), '고친 코드 0');
  await until(() => lastApplied(B) === p1[0].snapshot, 'B 가 올린 스냅샷 기록');
  await until(() => A.localCode().some((e) => e.status === 'ok'), 'A 사본 맞춤 알림'); // 미리 준비된 A 사본은 알림으로 맞춰진다
  assert.equal(fs.readFileSync(path.join(A.wt, 'b0.txt'), 'utf8'), '고친 코드 0');

  // 2) A 가 실행: 실행 전에 B 의 변경을 받고, 올리는 것은 증분. B 는 알림으로 맞춰진다
  await chat(A, '@claude a0 만들어줘');
  const p2 = await waitParts(2);
  assert.equal(p2[1].prevSnapshot, p1[0].snapshot);
  assert.equal(fs.readFileSync(path.join(A.wt, 'b0.txt'), 'utf8'), '고친 코드 0'); // 실행 전에 맞춰졌다
  assert.equal(fs.readFileSync(path.join(A.wt, 'a0.txt'), 'utf8'), '고친 코드 0');
  await until(() => B.localCode().some((e) => e.repoId === repo.id && e.status === 'ok'), 'B 사본 맞춤 알림');
  assert.equal(fs.readFileSync(path.join(B.wt, 'a0.txt'), 'utf8'), '고친 코드 0');
  assert.equal(lastApplied(B), p2[1].snapshot);
  assert.equal(g(B.src, 'rev-parse', `refs/rooms/${roomId}/${repo.id}`), p2[1].snapshot); // 원본 이름표
  assert.equal(g(B.src, 'branch', '--show-current'), 'main'); // 원본은 그대로
  assert.equal(g(B.src, 'status', '--porcelain'), '');

  // 3) B 가 다시 실행: 이미 맞춰져 있으니 받지 않고, 그 위의 증분을 올린다. A 는 알림으로 맞춰진다
  await chat(B, '@claude b1 만들어줘');
  const p3 = await waitParts(3);
  assert.equal(p3[2].prevSnapshot, p2[1].snapshot);
  await until(() => A.localCode().filter((e) => e.status === 'ok').length >= 2, 'A 사본 맞춤 알림');
  assert.equal(fs.readFileSync(path.join(A.wt, 'b1.txt'), 'utf8'), '고친 코드 1');
  assert.equal(g(A.src, 'rev-parse', `refs/rooms/${roomId}/${repo.id}`), p3[2].snapshot);

  // 4) 레포를 연결하지 않은 C 가 실행: 원본을 자동으로 받고(clone), 사본을 맞춘 뒤 증분을 올린다
  await chat(C, '@claude c0 만들어줘');
  const p4 = await waitParts(4);
  assert.equal(p4[3].prevSnapshot, p3[2].snapshot);
  assert.ok(C.config().rooms[roomId].repos[repo.id].startsWith(path.join(C.home, 'repos')));
  for (const f of ['a0.txt', 'b0.txt', 'b1.txt', 'c0.txt']) assert.ok(fs.existsSync(path.join(C.wt, f)), f);
  await until(() => A.localCode().filter((e) => e.status === 'ok').length >= 3, 'A 가 C 의 변경 맞춤');
  assert.equal(fs.existsSync(path.join(A.wt, 'c0.txt')), true);
  assert.equal(await (async () => (await parts()).length)(), 4);
});

test('다른 사람이 기준을 바꿔 사본이 비워지면: 알림으로 새 기준에 맞춘다', { timeout: 120000 }, async () => {
  const bare = path.join(tmp, 'r2.git');
  const seed = path.join(tmp, 'seed2');
  fs.mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), 'r\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-q', '-m', 'init');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(seed, 'remote', 'add', 'origin', bare);
  g(seed, 'push', '-q', 'origin', 'main');
  g(seed, 'switch', '-q', '-c', 'dev');
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'd\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-q', '-m', 'dev');
  g(seed, 'push', '-q', 'origin', 'dev');
  const devTip = g(bare, 'rev-parse', 'dev');
  const serverUrl = `http://localhost:${server.port}`;

  const clone = path.join(tmp, 'D2-clone');
  g(tmp, 'clone', '-q', bare, clone);
  const A = mac('A2', []);
  const D = mac('D2', ['d0.txt', 'd1.txt'], {}, [{ path: clone, name: 'r', remoteUrl: bare }]);
  await A.call('signup', { serverUrl, email: 'a2@x.com', password: 'password1', name: 'a2' });
  await D.call('signup', { serverUrl, email: 'd2@x.com', password: 'password1', name: 'd2' });
  const room = await A.call('createRoom', { name: '기준 변경' });
  await D.call('joinRoom', { inviteCode: room.inviteCode });
  const roomId = room.id;
  const repo = await setRoomRepo(serverUrl, room, { name: 'r', remoteUrl: bare, baseBranch: 'main' });
  await D.call('openRoom', { roomId });
  const wt = path.join(D.home, String(roomId), 'repos', `${repo.id}-r`);
  const parts = async () => (await (await fetch(`${serverUrl}/rooms/${roomId}/code/${repo.id}`, { headers: { authorization: `Bearer ${A.token()}` } })).json()).parts;

  await D.call('sendMessage', { roomId, text: '@claude 첫 실행' });
  await until(async () => (await parts()).length === 1, '첫 조각');
  assert.equal(fs.readFileSync(path.join(wt, 'd0.txt'), 'utf8'), '고친 코드 0');

  // 다른 멤버가 방 도구로 기준 브랜치를 바꾼다(서버가 코드 상태를 비우고 CODE_CHANGED 를 알린다)
  assert.deepEqual(D.localCode(), []); // 내가 올린 변경 알림은 맞추지 않는다
  await setRoomRepo(serverUrl, room, { repoId: repo.id, remoteUrl: bare, baseBranch: 'dev' });
  await until(async () => (await parts()).length === 0, '서버가 코드 상태를 비움');
  const ev = await until(() => D.localCode()[0], '맞춤 알림');
  assert.deepEqual([ev.roomId, ev.repoId, ev.status], [roomId, repo.id, 'ok']);
  assert.equal(g(wt, 'rev-parse', 'HEAD'), devTip);
  assert.equal(g(wt, 'status', '--porcelain'), '');
  assert.equal(D.config().rooms[roomId]?.code?.[repo.id], undefined); // 서버가 비웠으니 맞춰 둔 스냅샷 기록도 없다
});

test('레포를 정하면: 요청한 맥은 실행이 끝난 뒤, 다른 맥은 바로 사본을 준비한다. 레포를 빼면 사본을 지우되 올리지 않은 변경이 있으면 남긴다', { timeout: 120000 }, async () => {
  const bare = path.join(tmp, 'r3.git');
  const seed = path.join(tmp, 'seed3');
  fs.mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), 'r\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-q', '-m', 'init');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(seed, 'remote', 'add', 'origin', bare);
  g(seed, 'push', '-q', 'origin', 'main');
  const serverUrl = `http://localhost:${server.port}`;

  const cloneOf = (label) => {
    const dir = path.join(tmp, `${label}-clone`);
    g(tmp, 'clone', '-q', bare, dir);
    return [{ path: dir, name: 'r', remoteUrl: bare }];
  };
  const toolOut = path.join(tmp, 'room-tool-out.json');
  const R = mac('R3', [], {
    FAKE_ROOM_TOOL: JSON.stringify({ name: 'room_set_repo', input: { remoteUrl: bare, name: 'r', baseBranch: 'main' } }),
    FAKE_AFTER_TOOL_MS: '1500', FAKE_ROOM_TOOL_OUT: toolOut,
  }, cloneOf('R3'));
  const O1 = mac('O31', [], {}, cloneOf('O31'));
  const O2 = mac('O32', [], {}, cloneOf('O32'));
  const macs = [R, O1, O2];
  for (const [m, name] of [[R, 'r3'], [O1, 'o31'], [O2, 'o32']]) await m.call('signup', { serverUrl, email: `${name}@x.com`, password: 'password1', name });
  const room = await R.call('createRoom', { name: '사본 준비' });
  await O1.call('joinRoom', { inviteCode: room.inviteCode });
  await O2.call('joinRoom', { inviteCode: room.inviteCode });
  const roomId = room.id;
  for (const m of macs) await m.call('openRoom', { roomId });
  const wtOf = (m, repoId) => path.join(m.home, String(roomId), 'repos', `${repoId}-r`);

  // R 의 실행 중에 Claude 가 방 도구로 레포를 정한다
  await R.call('sendMessage', { roomId, text: '@claude 레포 정해줘' });
  const out = await until(() => fs.existsSync(toolOut) && JSON.parse(fs.readFileSync(toolOut, 'utf8')), '방 도구 결과');
  assert.equal(out.ok, true);
  assert.match(out.text, /지금 사본을 준비해요 · 다음 요청부터 바로 써요/);
  const repoId = (await R.call('openRoom', { roomId })).state.repos[0].id;
  // 다른 맥은 바로 준비한다(원본 레포에 사본이 등록된다)
  for (const m of [O1, O2]) {
    await until(() => fs.existsSync(path.join(wtOf(m, repoId), 'README.md')), `${m.label} 사본 준비`);
    assert.match(g(path.join(tmp, `${m.label}-clone`), 'worktree', 'list'), new RegExp(`${repoId}-r`));
  }
  // 요청한 맥은 실행 중에는 만들지 않고(작업 폴더는 시작 때 고정) 끝난 뒤에 만든다
  assert.equal(out.reposDirExists, false);
  await until(() => fs.existsSync(path.join(wtOf(R, repoId), 'README.md')), 'R 사본 준비(실행이 끝난 뒤)');

  // O2 사본에 서버에 올리지 않은 변경이 있다
  fs.writeFileSync(path.join(wtOf(O2, repoId), 'mine.txt'), '아직 안 올림');
  await removeRoomRepo(serverUrl, room, repoId);
  await until(() => !fs.existsSync(wtOf(O1, repoId)) && !fs.existsSync(wtOf(R, repoId)), '깨끗한 사본 정리');
  await until(() => !g(path.join(tmp, 'O31-clone'), 'worktree', 'list').includes(`${repoId}-r`), '원본의 사본 등록 정리');
  const kept = await until(() => O2.events('local.worktreesKept')[0], 'O2 남김 알림');
  assert.deepEqual([kept.roomId, kept.kept.map((k) => [k.repoId, k.name, k.reason])], [roomId, [[repoId, 'r', 'DIRTY']]]);
  assert.equal(fs.readFileSync(path.join(wtOf(O2, repoId), 'mine.txt'), 'utf8'), '아직 안 올림');
  assert.deepEqual(O1.events('local.worktreesKept'), []);
});

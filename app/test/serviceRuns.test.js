import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { MSG } from '@baton/shared/protocol.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); }
  throw new Error('시간 초과');
};
const ENV = ['BATON_HOME', 'BATON_NO_BACKGROUND', 'CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'FAKE_STREAM', 'FAKE_RECORD', 'FAKE_TRANSCRIPT', 'FAKE_SLEEP_MS'];

// 가짜 서버(웹소켓 + HTTP): 받은 메시지를 log 에 남기고, 방 상태 조회·heartbeat 에 답하며, 방 열기(ROOM_OPEN)는 오류로 답한다
async function fakeServer() {
  const log = [];
  const state = { manifest: [] };
  let socket = null;
  const httpSrv = http.createServer((req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/rooms/5/shared-manifest')) return json(200, state.manifest);
    if (req.method === 'PUT' && req.url.startsWith('/rooms/5/shared-upload')) { req.resume(); return void req.on('end', () => { log.push({ type: 'SHARED_UPLOAD', url: req.url }); json(413, {}); }); }
    if (req.method === 'PUT' && req.url.startsWith('/rooms/5/transcript-upload')) {
      req.resume();
      return void req.on('end', () => { log.push({ type: 'TRANSCRIPT_UPLOAD', url: req.url }); json(200, { uploadId: 'tu1' }); });
    }
    json(404, {});
  });
  const wss = new WebSocketServer({ server: httpSrv, path: '/ws' });
  wss.on('connection', (ws) => {
    socket = ws;
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      const reply = (ok, rest) => ws.send(JSON.stringify({ type: 'reply', replyTo: m.id, ok, ...rest }));
      if (m.type !== MSG.AUTH) log.push(m);
      if (m.type === MSG.AUTH) return reply(true, { data: { user: { id: 1 } } });
      if (m.type === MSG.ROOM_STATE_GET) return reply(true, { data: { state: { room: { id: 5, name: 'r' }, repos: [] } } });
      if (m.type === MSG.ROOM_OPEN) return reply(false, { error: 'ROOM_OPEN_SHOULD_NOT_BE_CALLED' });
      if (m.type === MSG.RUN_HEARTBEAT) return reply(true, { data: { running: true } });
      return reply(true, { data: null });
    });
  });
  await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
  const runStart = (requestId) => ({ requestId, roomId: 5, sessionId: null, transcriptVersion: 0, requesterName: '가', body: 'hi', chatsSince: [] });
  return {
    log, state, port: httpSrv.address().port,
    push: (m) => socket.send(JSON.stringify(m)),
    startRun: (requestId) => socket.send(JSON.stringify({ type: MSG.RUN_START, runStart: runStart(requestId) })),
    ready: () => until(() => socket),
    close: async () => { wss.clients.forEach((c) => c.terminate()); wss.close(); await new Promise((r) => httpSrv.close(r)); },
  };
}

async function withService(fn, { rooms = () => ({}) } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-svcruns-'));
  const fake = path.join(fx, 'fake-claude.mjs');
  fs.chmodSync(fake, 0o755);
  const srv = await fakeServer();
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'home', 'config.json'), JSON.stringify({ serverUrl: `http://127.0.0.1:${srv.port}`, token: 't', user: { id: 1, name: '가' }, rooms: rooms(tmp) }));
  Object.assign(process.env, {
    BATON_HOME: path.join(tmp, 'home'), BATON_NO_BACKGROUND: '1', CLAUDE_BIN: fake, CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
    FAKE_STREAM: path.join(fx, 'stream-ok.jsonl'), FAKE_RECORD: path.join(tmp, 'rec.json'), FAKE_TRANSCRIPT: '{"t":1}\n',
  });
  const { createService } = await import('../main/service.js');
  const events = [];
  const service = createService({ emit: (channel, payload) => events.push({ channel, payload }), relaunch: () => {} });
  try {
    await service.start();
    await srv.ready();
    await fn({ srv, service, tmp, events });
  } finally {
    service.stop();
    service.getClient()?.close();
    await sleep(100);
    await srv.close();
    for (const k of ENV) delete process.env[k];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const types = (srv, requestId) => srv.log.filter((m) => m.requestId === requestId).map((m) => m.type);

test('service: 방 상태만 필요한 곳은 ROOM_STATE_GET 을 부르고 ROOM_OPEN 은 부르지 않는다. 대화 원본은 파일로 올려 transcriptUploadId 로 싣는다', { timeout: 60000 }, async () => {
  await withService(async ({ srv }) => {
    srv.startRun(1);
    await until(() => srv.log.some((m) => m.type === MSG.RUN_FINISH));
    assert.ok(srv.log.some((m) => m.type === MSG.ROOM_STATE_GET && m.roomId === 5));
    assert.equal(srv.log.some((m) => m.type === MSG.ROOM_OPEN), false);
    const fin = srv.log.find((m) => m.type === MSG.RUN_FINISH);
    assert.equal(fin.transcriptUploadId, 'tu1');
    assert.equal('transcript' in fin, false);
    assert.equal(srv.log.some((m) => m.type === 'TRANSCRIPT_UPLOAD'), true);
    assert.equal(srv.log.some((m) => m.type === MSG.RUN_FAIL), false);
  });
});

test('service: 같은 방에서 이미 도는 실행이 있으면 새 RUN_START 는 앞 실행을 정리한 뒤 시작한다(겹치지 않는다)', { timeout: 60000 }, async () => {
  await withService(async ({ srv, tmp }) => {
    process.env.FAKE_SLEEP_MS = '30000'; // 첫 실행은 오래 붙들려 있다
    srv.startRun(1);
    await until(() => fs.existsSync(path.join(tmp, 'rec.json'))); // claude 가 떴다
    delete process.env.FAKE_SLEEP_MS;
    srv.startRun(2); // 서버가 앞 실행을 실패 처리하고 다음 요청을 배정한 상황
    await until(() => srv.log.some((m) => m.type === MSG.RUN_FINISH && m.requestId === 2));
    const firstFail = srv.log.findIndex((m) => m.type === MSG.RUN_FAIL && m.requestId === 1);
    const secondBeat = srv.log.findIndex((m) => m.type === MSG.RUN_HEARTBEAT && m.requestId === 2);
    assert.ok(firstFail >= 0, '앞 실행은 중단된다');
    assert.ok(secondBeat > firstFail, '앞 실행이 끝난 뒤에 두 번째가 시작된다');
    assert.equal(types(srv, 1).includes(MSG.RUN_FINISH), false);
  });
});

test('service: claudeLoginCancel 처리기 — 진행 중인 로그인이 없으면 {canceled:false}', { timeout: 30000 }, async () => {
  await withService(async ({ service }) => {
    assert.deepEqual(await service.handlers.claudeLoginCancel(), { canceled: false });
  });
});

test('service: 실행 직전 공유 파일 올리기가 실패하면 실행하지 않고 그 사유로 RUN_FAIL, 내 수정본은 서버 내용으로 덮이지 않는다', { timeout: 60000 }, async () => {
  await withService(async ({ srv, tmp }) => {
    const shared = path.join(tmp, 'home', '5', 'shared');
    fs.mkdirSync(shared, { recursive: true });
    const v1 = 'v1';
    srv.state.manifest = [{ path: 'a.md', sha256: createHash('sha256').update(v1).digest('hex') }];
    fs.writeFileSync(path.join(tmp, 'home', '5', 'shared-synced.json'), JSON.stringify({ 'a.md': srv.state.manifest[0].sha256 }));
    fs.writeFileSync(path.join(shared, 'a.md'), '내가 고침');
    fs.writeFileSync(path.join(shared, 'new.md'), '새 파일');
    srv.startRun(1);
    await until(() => srv.log.some((m) => m.type === MSG.RUN_FAIL));
    assert.equal(srv.log.find((m) => m.type === MSG.RUN_FAIL).reason, 'FILE_TOO_LARGE');
    assert.equal(fs.existsSync(path.join(tmp, 'rec.json')), false); // claude 는 실행되지 않았다
    assert.equal(srv.log.some((m) => m.type === MSG.RUN_FINISH), false);
    assert.equal(fs.readFileSync(path.join(shared, 'a.md'), 'utf8'), '내가 고침');
    assert.equal(fs.readFileSync(path.join(shared, 'new.md'), 'utf8'), '새 파일');
  });
});

// 방에서 레포가 빠지면 그 사본을 치운다. 안 올린 변경이 있으면 남기고 알린다(local.worktreesKept)
function repoFixture(tmp) {
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' }).toString().trim();
  const bare = path.join(tmp, 'r.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'a.txt'), 'a');
  g(seed, 'add', '.');
  g(seed, 'commit', '-q', '-m', 'init');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(seed, 'remote', 'add', 'origin', bare);
  g(seed, 'push', '-q', 'origin', 'main');
  const src = path.join(tmp, 'src');
  g(tmp, 'clone', '-q', bare, src);
  const wt = path.join(tmp, 'home', '5', 'repos', '1-r');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  g(src, 'worktree', 'add', '--detach', wt, 'origin/main');
  const repo = { id: 1, name: 'r', remoteUrl: bare, baseBranch: 'main', workBranch: '' };
  return { g, bare, src, wt, repo };
}
const roomState = (repos) => ({ type: MSG.ROOM_STATE, state: { room: { id: 5, name: 'r' }, repos } });
const kept = (events) => events.filter((e) => e.payload?.type === 'local.worktreesKept').flatMap((e) => e.payload.kept);

test('service: 원본 폴더를 옮겨 사본이 깨졌어도 레포를 뺄 때 사본을 고쳐 읽고, 올리지 않은 변경이 없으면 치운다(DIRTY 로 막지 않는다)', { timeout: 60000 }, async () => {
  let fx;
  await withService(async ({ srv, tmp, events }) => {
    await srv.ready();
    srv.push(roomState([fx.repo]));
    await sleep(200);
    srv.push(roomState([]));
    await until(() => !fs.existsSync(fx.wt));
    assert.deepEqual(kept(events), []);
  }, { rooms: (tmp) => {
    fx = repoFixture(tmp);
    const moved = `${fx.src}-moved`;
    fs.renameSync(fx.src, moved); // 원본을 옮겼다 — 사본의 .git 은 옛 위치를 가리킨다
    return { 5: { repos: { 1: moved } } };
  } });
});

test('service: 사본을 읽지 못하면 "올리지 않은 변경(DIRTY)"이 아니라 읽지 못했다(FAILED)고 알리고 사본은 남긴다', { timeout: 60000 }, async () => {
  let fx;
  await withService(async ({ srv, events }) => {
    srv.push(roomState([fx.repo]));
    await sleep(200);
    srv.push(roomState([]));
    await until(() => kept(events).length);
    assert.deepEqual(kept(events).map((k) => [k.repoId, k.reason]), [[1, 'FAILED']]);
    assert.equal(fs.existsSync(fx.wt), true);
  }, { rooms: (tmp) => {
    fx = repoFixture(tmp);
    fs.rmSync(path.join(fx.wt, '.git')); // 사본이 git 폴더가 아니게 깨뜨린다(고칠 방법 없음)
    return { 5: { repos: { 1: fx.src } } };
  } });
});

test('service: 레포 카드(checkRepos)·사본 맞추기도 방 상태만 가져온다', { timeout: 30000 }, async () => {
  await withService(async ({ srv, service }) => {
    assert.deepEqual(await service.handlers.checkRepos({ roomId: 5 }), { results: [] });
    assert.equal(srv.log.filter((m) => m.type === MSG.ROOM_STATE_GET).length, 1);
    assert.equal(srv.log.some((m) => m.type === MSG.ROOM_OPEN), false);
  });
});

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSideChats, sidePrompt, SIDE_TOOLS } from '../main/sideChat.js';
import { transcriptPath } from '../main/runner/sync.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FAKE = path.join(fx, 'fake-claude.mjs');
const SID = '11111111-2222-3333-4444-555555555555'; // 가짜 claude 가 내는 세션 id
const ROOM_S = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let tmp;
let roomDir;
before(() => {
  fs.chmodSync(FAKE, 0o755);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-side-'));
  roomDir = path.join(tmp, 'room5');
  fs.mkdirSync(roomDir);
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  process.env.FAKE_STREAM = path.join(fx, 'stream-ok.jsonl');
});
after(() => {
  for (const k of ['CLAUDE_CONFIG_DIR', 'FAKE_STREAM', 'FAKE_RECORD', 'FAKE_SLEEP_MS']) delete process.env[k];
  fs.rmSync(tmp, { recursive: true, force: true });
});

// 가짜 의존성으로 만든다. done(sideId) 는 그 사이드 채팅의 다음 side:done 을 기다린다
function setup({ session = ROOM_S, running = false, transcript = async () => 'T' } = {}) {
  const log = [];
  const waiters = [];
  const calls = { transcript: 0 };
  const emit = (channel, payload) => {
    log.push({ channel, ...payload });
    if (channel === 'side:done') {
      const i = waiters.findIndex((w) => w.sideId === payload.sideId);
      if (i >= 0) waiters.splice(i, 1)[0].resolve(payload);
    }
  };
  const sides = createSideChats({
    emit,
    getHttp: () => ({
      downloadTranscript: async (id, file) => {
        calls.transcript++;
        const t = await transcript(id);
        if (t === null) return false;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, t);
        return true;
      },
    }),
    roomDirOf: () => roomDir,
    isRunning: () => running,
    stateOf: async () => ({ room: { claudeSessionId: session } }),
    modelOf: () => ({}),
    claudeBin: FAKE,
  });
  const done = (sideId) => new Promise((resolve) => waiters.push({ sideId, resolve }));
  return { sides, log, calls, done };
}

// 한 번 묻고 끝날 때까지 기다린 뒤 가짜 claude 기록을 돌려준다
async function ask(t, a) {
  const record = path.join(tmp, `rec-${Math.random().toString(36).slice(2)}.json`);
  process.env.FAKE_RECORD = record;
  const finished = t.done(a.sideId);
  await t.sides.ask({ roomId: 5, ...a });
  const end = await finished;
  return { end, rec: fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) : null };
}

const after_ = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('첫 질문은 방 세션을 갈라 읽기 전용 도구로 묻고, 방 원본을 받아 둔다', async () => {
  const t = setup();
  const { end, rec } = await ask(t, { sideId: 'a', text: '질문', quote: '고른 글' });
  assert.deepEqual(end, { roomId: 5, sideId: 'a', ok: true });
  assert.equal(after_(rec.argv, '--resume'), ROOM_S);
  assert.ok(rec.argv.includes('--fork-session'));
  assert.equal(after_(rec.argv, '--tools'), SIDE_TOOLS.join(','));
  assert.deepEqual(rec.argv.slice(rec.argv.indexOf('--allowedTools') + 1, rec.argv.indexOf('--allowedTools') + 3), ['WebFetch', 'WebSearch']);
  assert.equal(after_(rec.argv, '--append-system-prompt'), '지금은 방 대화에서 갈라진 옆 대화다. 읽기만 할 수 있다. 사용자가 고른 글에 대해 묻는다.');
  for (const f of ['--mcp-config', '--chrome', '--permission-prompt-tool']) assert.ok(!rec.argv.includes(f), f);
  assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(roomDir));
  assert.equal(rec.stdin, '> 고른 글\n\n질문');
  assert.equal(fs.readFileSync(transcriptPath({ cwd: roomDir, sessionId: ROOM_S }), 'utf8'), 'T');
  const evs = t.log.filter((l) => l.channel === 'side:event');
  assert.ok(evs.length > 0 && evs.every((e) => e.sideId === 'a' && e.roomId === 5));
  assert.equal(t.log.at(-1).channel, 'side:done');
});

test('이어 묻기는 갈라진 세션을 잇고 원본을 다시 받지 않는다', async () => {
  const t = setup();
  await ask(t, { sideId: 'b', text: '하나', quote: 'q' });
  const { rec } = await ask(t, { sideId: 'b', text: '둘' });
  assert.equal(after_(rec.argv, '--resume'), SID);
  assert.ok(!rec.argv.includes('--fork-session'));
  assert.equal(rec.stdin, '둘');
  assert.equal(t.calls.transcript, 1);
});

test('방 세션이 없으면 앞 대화 없이 새로 시작한다', async () => {
  const t = setup({ session: null });
  const { rec } = await ask(t, { sideId: 'c', text: '질문', quote: 'q' });
  assert.ok(!rec.argv.includes('--resume'));
  assert.equal(t.calls.transcript, 0);
});

test('이 맥에서 방 실행이 돌면 원본을 받지 않고 그대로 갈라진다', async () => {
  const t = setup({ running: true });
  const { rec } = await ask(t, { sideId: 'd', text: '질문' });
  assert.equal(t.calls.transcript, 0);
  assert.equal(after_(rec.argv, '--resume'), ROOM_S);
  assert.ok(rec.argv.includes('--fork-session'));
});

test('원본을 못 받으면 실행하지 않고 TRANSCRIPT_FAILED', async () => {
  const t = setup({ transcript: async () => { throw new Error('net'); } });
  const { end, rec } = await ask(t, { sideId: 'e', text: '질문' });
  assert.deepEqual(end, { roomId: 5, sideId: 'e', ok: false, error: 'TRANSCRIPT_FAILED' });
  assert.equal(rec, null);
});

test('다른 sideId 가 오면 앞 실행을 멈추고(CANCELED) 새로 갈라진다', async () => {
  const t = setup();
  process.env.FAKE_SLEEP_MS = '3000';
  const first = t.done('f1');
  await t.sides.ask({ roomId: 5, sideId: 'f1', text: '느린 질문' });
  await new Promise((r) => setTimeout(r, 300));
  delete process.env.FAKE_SLEEP_MS;
  const second = ask(t, { sideId: 'f2', text: '새 질문' });
  assert.deepEqual(await first, { roomId: 5, sideId: 'f1', ok: false, error: 'CANCELED' });
  const { end, rec } = await second;
  assert.equal(end.ok, true);
  assert.ok(rec.argv.includes('--fork-session'));
  assert.ok(!t.log.some((l) => l.channel === 'side:event' && l.sideId === 'f1'));
});

test('세션 id 를 받기 전에 멈추면 다음 질문은 다시 방에서 갈라진다', async () => {
  const t = setup();
  process.env.FAKE_SLEEP_MS = '3000';
  const first = t.done('g');
  await t.sides.ask({ roomId: 5, sideId: 'g', text: '느린 질문' });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(t.sides.stop({ roomId: 5, sideId: 'g' }), { stopped: true });
  assert.equal((await first).error, 'CANCELED');
  delete process.env.FAKE_SLEEP_MS;
  const { rec } = await ask(t, { sideId: 'g', text: '다시' });
  assert.equal(after_(rec.argv, '--resume'), ROOM_S);
  assert.ok(rec.argv.includes('--fork-session'));
});

test('같은 사이드 채팅이 도는 중에 또 물으면 BUSY', async () => {
  const t = setup();
  process.env.FAKE_SLEEP_MS = '1000';
  const first = t.done('h');
  await t.sides.ask({ roomId: 5, sideId: 'h', text: '하나' });
  await assert.rejects(t.sides.ask({ roomId: 5, sideId: 'h', text: '둘' }), /BUSY/);
  delete process.env.FAKE_SLEEP_MS;
  await first;
});

test('sidePrompt: 줄마다 인용, 빈 줄은 >', () => {
  assert.equal(sidePrompt('a\nb', '질문'), '> a\n> b\n\n질문');
  assert.equal(sidePrompt('a\n\nb', '질문'), '> a\n>\n> b\n\n질문');
  assert.equal(sidePrompt(undefined, '질문'), '질문');
});

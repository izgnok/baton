import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server/src/index.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); }
  throw new Error('시간 초과');
};

test('service: RUN_INJECT 를 받으면 실행 중 claude 에 글을 넣고 RUN_INJECTED(ok) 를 보낸다', { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-service-'));
  const fake = path.join(fx, 'fake-claude.mjs');
  fs.chmodSync(fake, 0o755);
  Object.assign(process.env, {
    BATON_HOME: path.join(tmp, 'home'), BATON_NO_BACKGROUND: '1', CLAUDE_BIN: fake,
    FAKE_STREAM: path.join(fx, 'stream-ok.jsonl'), FAKE_RECORD: path.join(tmp, 'rec.json'),
    FAKE_INJECT_WAIT: '20000', FAKE_INJECT_OUT: path.join(tmp, 'inject.json'),
  });
  const srv = await startServer({ port: 0, dataDir: path.join(tmp, 'data') });
  const { createService } = await import('../main/service.js');
  const events = [];
  const service = createService({ emit: (channel, payload) => events.push({ channel, payload }), relaunch: () => {} });
  try {
    await service.start();
    const { handlers: h } = service;
    await h.signup({ serverUrl: `http://localhost:${srv.port}`, email: 'a@x.com', password: 'password1', name: '가' });
    const room = await h.createRoom({ name: '방' });
    const statusOf = (id) => events.map((e) => e.payload).filter((m) => m.message?.id === id).at(-1)?.message.status;

    const first = await h.sendMessage({ roomId: room.id, text: '@claude 하나' });
    const second = await h.sendMessage({ roomId: room.id, text: '@claude 둘' });
    assert.equal(second.status, 'queued');
    await until(() => fs.existsSync(path.join(tmp, 'rec.json')), 10000); // claude 가 떴다
    await h.injectRequest({ roomId: room.id, requestId: second.id });
    await until(() => statusOf(second.id) === 'injected');
    await until(() => fs.existsSync(path.join(tmp, 'inject.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'inject.json'), 'utf8')), ['[추가 - 가]\n둘']);
    await until(() => ['done', 'failed'].includes(statusOf(first.id))); // 실행은 이어서 끝난다
    assert.equal(statusOf(second.id), 'injected'); // 다음 요청으로 다시 실행되지 않는다

  } finally {
    service.stop();
    service.getClient()?.close();
    await sleep(100);
    await srv.close();
    for (const k of ['BATON_HOME', 'BATON_NO_BACKGROUND', 'CLAUDE_BIN', 'FAKE_STREAM', 'FAKE_RECORD', 'FAKE_INJECT_WAIT', 'FAKE_INJECT_OUT']) delete process.env[k];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

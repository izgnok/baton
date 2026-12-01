import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../../server/src/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('service: PATH 약속 전에는 자식 프로세스를 띄우지 않고, 설정·목록 읽기는 기다리지 않는다', { timeout: 30000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-pathgate-'));
  const marker = path.join(tmp, 'spawned');
  const fake = path.join(tmp, 'fake-claude.sh');
  fs.writeFileSync(fake, `#!/bin/sh\necho x >> "${marker}"\necho '{"loggedIn":true}'\n`, { mode: 0o755 });
  Object.assign(process.env, { BATON_HOME: path.join(tmp, 'home'), BATON_NO_BACKGROUND: '1', CLAUDE_BIN: fake });
  const { createService } = await import('../main/service.js');
  let release;
  const pathReady = new Promise((r) => { release = r; });
  const service = createService({ emit: () => {}, relaunch: () => {}, pathReady });
  try {
    await service.start();
    const { handlers: h } = service;
    const status = h.claudeStatus(); // claude 를 띄우는 호출
    const focus = service.onFocus(); // git·claude 를 띄우는 창 포커스
    assert.equal((await h.getConfig()).loggedIn, false); // PATH 를 기다리지 않는다
    await assert.rejects(h.listRooms(), { message: 'NOT_LOGGED_IN' });
    await sleep(300);
    assert.equal(fs.existsSync(marker), false, 'PATH 확정 전에 자식 프로세스를 띄웠다');
    release();
    assert.equal((await status).loggedIn, true);
    await focus;
    assert.equal(fs.existsSync(marker), true);
  } finally {
    service.stop();
    for (const k of ['BATON_HOME', 'BATON_NO_BACKGROUND', 'CLAUDE_BIN']) delete process.env[k];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('service: listSharedManifest 는 로그인 안 됐으면 NOT_LOGGED_IN, 됐으면 동기화 없이 목록만 받는다', { timeout: 30000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-manifest-'));
  Object.assign(process.env, { BATON_HOME: path.join(tmp, 'home'), BATON_NO_BACKGROUND: '1' });
  const srv = await startServer({ port: 0, dataDir: path.join(tmp, 'data') });
  const { createService } = await import('../main/service.js');
  const service = createService({ emit: () => {}, relaunch: () => {} });
  try {
    await service.start();
    const { handlers: h } = service;
    await assert.rejects(h.listSharedManifest({ roomId: 1 }), { message: 'NOT_LOGGED_IN' });
    await h.signup({ serverUrl: `http://localhost:${srv.port}`, email: 'a@x.com', password: 'password1', name: '가' });
    const room = await h.createRoom({ name: '방' });
    const m = await h.listSharedManifest({ roomId: room.id });
    assert.ok(m && typeof m === 'object');
    assert.equal(fs.existsSync(path.join(tmp, 'home', String(room.id), 'shared')), false); // 내 PC 에 받지 않았다
  } finally {
    service.stop();
    service.getClient()?.close();
    await sleep(100);
    await srv.close();
    for (const k of ['BATON_HOME', 'BATON_NO_BACKGROUND']) delete process.env[k];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

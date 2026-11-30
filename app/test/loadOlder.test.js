import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server/src/index.js';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fx = path.join(appDir, 'test', 'fixtures');
fs.chmodSync(path.join(fx, 'fake-claude.mjs'), 0o755);

test('loadOlder: openRoom 의 hasMore 와 beforeId 이전 페이지(코어 → 서버)', { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-older-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const server = await startServer({ port: 0, dataDir: path.join(tmp, 'data'), commit: null });
  const child = spawn(process.execPath, ['main/core.js'], {
    cwd: appDir,
    env: { ...process.env, BATON_HOME: home, BATON_NO_BACKGROUND: '1', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), CLAUDE_BIN: path.join(fx, 'fake-claude.mjs') },
  });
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
    for (let i = 0; i < 600 && !lines.some((x) => x.id === mine); i++) await new Promise((r) => setTimeout(r, 50));
    const m = lines.find((x) => x.id === mine);
    assert.ok(m?.ok, `${name}: ${m?.error ?? '응답 없음'}`);
    return m.data;
  };
  try {
    await call('signup', { serverUrl: `http://localhost:${server.port}`, email: 'a@x.com', password: 'password1', name: 'a' });
    const room = await call('createRoom', { name: '기록' });
    for (let i = 0; i < 3; i++) await call('sendMessage', { roomId: room.id, text: `m${i}` });
    const opened = await call('openRoom', { roomId: room.id });
    assert.deepEqual([opened.messages.length, opened.hasMore], [3, false]);
    const older = await call('loadOlder', { roomId: room.id, beforeId: opened.messages[2].id });
    assert.deepEqual([older.messages.map((m) => m.body), older.hasMore], [['m0', 'm1'], false]);
  } finally {
    child.kill();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeUpdate, claudeLogin, claudeLoginCancel } from '../main/claudeAuth.js';

// 가짜 claude: --version 은 버전 파일 내용, update 는 버전 파일을 바꾼다
function fake(dir, { before = '2.1.265 (Claude Code)', after = '2.1.300 (Claude Code)', fail = false } = {}) {
  const ver = path.join(dir, 'ver');
  fs.writeFileSync(ver, before);
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then cat "${ver}"; exit 0; fi
if [ "$1" = "update" ]; then ${fail ? 'echo nope >&2; exit 1' : `printf '%s' '${after}' > "${ver}"; echo updated`}; fi
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

test('claudeUpdate: 버전이 바뀌면 before·after 와 updated true', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-cu-'));
  process.env.CLAUDE_BIN = fake(dir);
  try {
    assert.deepEqual(await claudeUpdate(), { ok: true, updated: true, before: '2.1.265', after: '2.1.300' });
  } finally { delete process.env.CLAUDE_BIN; }
});

test('claudeUpdate: 이미 최신이면 updated false, 실패해도 던지지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-cu-'));
  process.env.CLAUDE_BIN = fake(dir, { after: '2.1.265 (Claude Code)' });
  try {
    assert.deepEqual(await claudeUpdate(), { ok: true, updated: false, before: '2.1.265', after: '2.1.265' });
    process.env.CLAUDE_BIN = fake(fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-cu-')), { fail: true });
    assert.equal((await claudeUpdate()).ok, false);
    process.env.CLAUDE_BIN = path.join(dir, 'nope');
    assert.equal((await claudeUpdate()).ok, false);
  } finally { delete process.env.CLAUDE_BIN; }
});

// 가짜 `claude auth login`: 실행할 때마다 로그에 pid 한 줄을 남기고 secs 초 뒤 code 로 끝난다
function fakeLogin({ secs = 30, code = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-cl-'));
  const log = path.join(dir, 'log');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then echo $$ >> "${log}"; ${code === 0 ? `exec sleep ${secs}` : `exit ${code}`}; fi
`);
  fs.chmodSync(bin, 0o755);
  process.env.CLAUDE_BIN = bin;
  return { runs: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number) : []), dir };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

test('claudeLogin: 제한 시간을 넘기면 프로세스를 끝내고 LOGIN_TIMEOUT 으로 실패한다', async () => {
  const f = fakeLogin();
  try {
    const t0 = Date.now();
    await assert.rejects(claudeLogin({ timeoutMs: 300 }), { message: 'LOGIN_TIMEOUT' });
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(claudeLoginCancel(), false); // 끝났으니 진행 중인 로그인이 없다
    await until(() => f.runs().length > 0);
    assert.equal(alive(f.runs()[0]), false);
  } finally { delete process.env.CLAUDE_BIN; }
});

test('claudeLoginCancel: 진행 중인 로그인을 끝내고(CLAUDE_LOGIN_CANCELED) 진행 중이 아니면 false', async () => {
  const f = fakeLogin();
  try {
    assert.equal(claudeLoginCancel(), false);
    const p = claudeLogin();
    const failed = assert.rejects(p, { message: 'CLAUDE_LOGIN_CANCELED' });
    await until(() => f.runs().length > 0);
    assert.equal(claudeLoginCancel(), true);
    await failed;
    assert.equal(alive(f.runs()[0]), false);
    assert.equal(claudeLoginCancel(), false);
  } finally { delete process.env.CLAUDE_BIN; }
});

test('claudeLogin: 진행 중에 또 부르면 새로 띄우지 않고 같은 로그인을 기다린다. 끝난 뒤에는 다시 띄울 수 있다', async () => {
  const f = fakeLogin({ secs: 0.3 });
  try {
    const [a, b] = [claudeLogin(), claudeLogin()];
    assert.equal(a, b);
    await Promise.all([a, b]);
    assert.equal(f.runs().length, 1);
    await claudeLogin();
    assert.equal(f.runs().length, 2);
  } finally { delete process.env.CLAUDE_BIN; }
});

test('claudeLogin: 비정상 종료는 CLAUDE_LOGIN_FAILED, 없는 실행 파일은 CLAUDE_NOT_FOUND', async () => {
  fakeLogin({ secs: 0, code: 3 });
  try {
    await assert.rejects(claudeLogin(), { message: 'CLAUDE_LOGIN_FAILED' });
    process.env.CLAUDE_BIN = path.join(os.tmpdir(), 'rooms-cl-nope');
    await assert.rejects(claudeLogin(), { message: 'CLAUDE_NOT_FOUND' });
  } finally { delete process.env.CLAUDE_BIN; }
});

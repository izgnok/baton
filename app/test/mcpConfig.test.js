import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMcpList, listMcp, loginMcp, writeDisabledMcp, mcpGroupOf } from '../main/mcpConfig.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmps = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-mcp-')); tmps.push(d); return d; };
after(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test('parseMcpList: 실제 출력(33줄)을 모두 읽고 묶음·상태를 나눈다', () => {
  const list = parseMcpList(fs.readFileSync(path.join(here, 'fixtures/mcp-list.txt'), 'utf8'));
  assert.equal(list.length, 37);
  const by = (n) => list.find((s) => s.name === n);
  assert.deepEqual(by('claude.ai Gmail'), { name: 'claude.ai Gmail', group: 'account', status: 'connected', detail: 'Connected' });
  assert.equal(by('claude.ai Slack').status, 'needsAuth');
  assert.equal(by('plugin:context7:context7').group, 'plugin');
  assert.deepEqual([by('mysql-ats-dv').group, by('mysql-ats-dv').status], ['local', 'failed']);
  assert.ok(by('mysql-ats-dv').detail.startsWith('Failed to connect'));
  assert.equal(by('idea').status, 'connected'); // 실행 대상에 (HTTP) 가 붙은 줄
  assert.equal(by('atlassian').status, 'connected'); // 실행 대상이 따옴표·공백이 많은 줄
  const count = (s) => list.filter((x) => x.status === s).length;
  assert.deepEqual([count('connected'), count('needsAuth'), count('failed')], [20, 10, 7]);
});

test('parseMcpList: 꺼짐 줄, 머리말·빈 줄·이상한 줄은 건너뛴다', () => {
  const text = 'Checking MCP server health…\n\nfoo: npx x - ⊘ Disabled for this project (use /mcp)\nplugin:a:b: https://x - - ✔ Connected\n상태 없는 줄: abc\n';
  assert.deepEqual(parseMcpList(text), [
    { name: 'foo', group: 'local', status: 'disabled', detail: 'Disabled for this project (use /mcp)' },
    { name: 'plugin:a:b', group: 'plugin', status: 'connected', detail: 'Connected' },
  ]);
  assert.deepEqual(parseMcpList(''), []);
  assert.deepEqual(parseMcpList(undefined), []);
  assert.deepEqual(['claude.ai X', 'plugin:a:b', 'mine'].map(mcpGroupOf), ['account', 'plugin', 'local']);
});

test('listMcp: 폴더를 만들어 그 폴더에서 claude mcp list 를 돌리고 stdin 은 쓰지 않는다', async () => {
  const cwd = path.join(tmpDir(), 'room');
  let seen;
  const out = await listMcp({ cwd, claudeBin: 'cl', run: async (bin, args, opts) => { seen = { bin, args, cwd: opts.cwd, env: opts.env }; return { stdout: 'a: x - ✔ Connected\n' }; } });
  assert.deepEqual([seen.bin, seen.args, seen.cwd, fs.existsSync(cwd)], ['cl', ['mcp', 'list'], cwd, true]);
  assert.equal(out[0].name, 'a');
});

test('loginMcp: 그 폴더에서 claude mcp login <이름> 을 돌리고, - 로 시작하는 이름은 막는다', async () => {
  const cwd = path.join(tmpDir(), 'room');
  let seen;
  await loginMcp({ cwd, name: 'claude.ai Slack', claudeBin: 'cl', run: async (bin, args, opts) => { seen = { bin, args, cwd: opts.cwd }; return { stdout: '' }; } });
  assert.deepEqual(seen, { bin: 'cl', args: ['mcp', 'login', 'claude.ai Slack'], cwd });
  await assert.rejects(loginMcp({ cwd, name: '--help', run: async () => ({}) }), /INVALID_INPUT/);
  await assert.rejects(loginMcp({ cwd, name: '', run: async () => ({}) }), /INVALID_INPUT/);
});

function claudeJson(obj) {
  const dir = tmpDir();
  const file = path.join(dir, '.claude.json');
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2), { mode: 0o600 });
  return { dir, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('writeDisabledMcp: 그 폴더 항목의 disabledMcpServers 만 바꾸고 다른 항목·값은 보존, 권한 유지', () => {
  const c = claudeJson({ theme: 'dark', projects: { '/other': { allowedTools: ['x'], disabledMcpServers: ['keep'] }, '/room': { hasTrustDialogAccepted: true } } });
  assert.equal(writeDisabledMcp({ file: c.file, dir: '/room', names: ['claude.ai Gmail', 'mysql'] }), true);
  assert.deepEqual(c.read(), {
    theme: 'dark',
    projects: { '/other': { allowedTools: ['x'], disabledMcpServers: ['keep'] }, '/room': { hasTrustDialogAccepted: true, disabledMcpServers: ['claude.ai Gmail', 'mysql'] } },
  });
  assert.equal(fs.statSync(c.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(c.dir), ['.claude.json']); // 임시 파일이 남지 않는다
});

test('writeDisabledMcp: 같은 값(순서 달라도)이면 쓰지 않는다 — 파일이 그대로(mtime 불변)', () => {
  const c = claudeJson({ projects: { '/room': { disabledMcpServers: ['a', 'b'] } } });
  const before = fs.statSync(c.file).mtimeMs;
  const ino = fs.statSync(c.file).ino;
  assert.equal(writeDisabledMcp({ file: c.file, dir: '/room', names: ['b', 'a'] }), false);
  assert.deepEqual([fs.statSync(c.file).mtimeMs, fs.statSync(c.file).ino], [before, ino]);
  // 항목이 없고 끌 것도 없으면 항목을 만들지 않는다
  assert.equal(writeDisabledMcp({ file: c.file, dir: '/new', names: [] }), false);
  assert.equal('/new' in c.read().projects, false);
});

test('writeDisabledMcp: 다시 켜면(빈 목록) 항목을 비우고, 설정 파일이 없으면 새로 만든다', () => {
  const c = claudeJson({ projects: { '/room': { disabledMcpServers: ['a'] } } });
  assert.equal(writeDisabledMcp({ file: c.file, dir: '/room', names: [] }), true);
  assert.deepEqual(c.read().projects['/room'].disabledMcpServers, []);
  const file = path.join(tmpDir(), 'new.json');
  assert.equal(writeDisabledMcp({ file, dir: '/room', names: ['a'] }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { projects: { '/room': { disabledMcpServers: ['a'] } } });
});

test('writeDisabledMcp: 깨진 JSON·객체가 아닌 값이면 던지고 파일을 건드리지 않는다', () => {
  for (const bad of ['{oops', '[1,2]', 'null']) {
    const c = claudeJson(bad);
    assert.throws(() => writeDisabledMcp({ file: c.file, dir: '/room', names: ['a'] }), /CLAUDE_JSON_UNREADABLE/);
    assert.equal(fs.readFileSync(c.file, 'utf8'), bad);
    assert.deepEqual(fs.readdirSync(c.dir), ['.claude.json']);
  }
});

test('실행 전 다시 적용: 다른 프로세스가 파일을 덮어써도 같은 호출로 끈 목록이 돌아온다', () => {
  const c = claudeJson({ projects: {} });
  const names = ['mysql'];
  writeDisabledMcp({ file: c.file, dir: '/room', names });
  fs.writeFileSync(c.file, JSON.stringify({ projects: { '/room': { disabledMcpServers: [] } } })); // 덮어씀
  assert.equal(writeDisabledMcp({ file: c.file, dir: '/room', names }), true);
  assert.deepEqual(c.read().projects['/room'].disabledMcpServers, ['mysql']);
});

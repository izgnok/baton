import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSharedSync, _test } from '../main/sharedSync.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');

// 서버 대신: 파일 목록(path → 내용), 흘려 올리기(uploadShared)와 지운 파일용 shared.put 처리
function fakeServer(files) {
  const puts = [];
  const uploads = [];
  const http = {
    getManifest: async () => Object.entries(files).map(([p, c]) => ({ path: p, sha256: sha(c) })).sort((a, b) => (a.path < b.path ? -1 : 1)),
    downloadShared: async (_r, p, file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, files[p]);
    },
    downloadTranscript: async () => false,
    uploadShared: async (_r, p, source, baseSha) => {
      uploads.push([p, baseSha]);
      const cur = files[p] === undefined ? null : sha(files[p]);
      const content = fs.readFileSync(source, 'utf8');
      if (cur === sha(content)) return { applied: false, conflict: false };
      if (cur !== baseSha) return { applied: false, conflict: true };
      files[p] = content;
      return { applied: true, conflict: false };
    },
  };
  const client = {
    http,
    async request(_type, { changes }) {
      puts.push(changes);
      const conflicts = [];
      for (const c of changes) {
        const cur = files[c.path] === undefined ? null : sha(files[c.path]);
        if (cur !== c.baseSha) { conflicts.push(c.path); continue; }
        delete files[c.path];
      }
      return { applied: [], conflicts };
    },
  };
  return { client, puts, uploads };
}

function setup(files) {
  const roomDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-ss-'));
  const srv = fakeServer(files);
  const conflicts = [];
  const ss = createSharedSync({
    getClient: () => srv.client, roomDirOf: () => roomDir, isRunning: () => false,
    onConflict: (_r, p) => conflicts.push(...p), watch: () => ({ on() {}, close() {} }),
  });
  const shared = path.join(roomDir, 'shared');
  return { ss, srv, files, roomDir, shared, conflicts };
}

test('처음 받을 땐 올리지 않고, 그 뒤 직접 고친 파일만 기준 sha 와 함께 올린다', async () => {
  const t = setup({ 'outputs/a.md': 'v1', 'memory/INDEX.md': 'i' });
  await t.ss.sync(1);
  assert.equal(t.srv.uploads.length, 0);
  assert.equal(fs.readFileSync(path.join(t.shared, 'outputs/a.md'), 'utf8'), 'v1');

  fs.writeFileSync(path.join(t.shared, 'outputs/a.md'), 'mine');
  fs.writeFileSync(path.join(t.shared, 'outputs/.DS_Store'), 'x'); // 숨김 파일은 올리지 않는다
  fs.writeFileSync(path.join(t.shared, 'new.md'), 'n');
  await t.ss.sync(1);
  assert.deepEqual(t.srv.uploads, [['new.md', null], ['outputs/a.md', sha('v1')]]); // 파일마다 흘려 올린다
  assert.equal(t.srv.puts.length, 0);
  assert.equal(t.files['outputs/a.md'], 'mine');
  assert.equal(t.files['new.md'], 'n');
});

test('누가 먼저 고쳤으면 내 수정본을 다른 이름으로 올리고 서버 내용을 받는다', async () => {
  const t = setup({ 'a.md': 'v1' });
  await t.ss.sync(1);
  fs.writeFileSync(path.join(t.shared, 'a.md'), 'mine');
  t.files['a.md'] = 'theirs'; // 다른 사람이 먼저 고침
  await t.ss.sync(1);
  assert.equal(t.conflicts.length, 1);
  const copy = t.conflicts[0];
  assert.match(copy, /^a \(내 수정 \d{4}-\d{6}\)\.md$/);
  assert.equal(t.files[copy], 'mine');
  assert.equal(fs.readFileSync(path.join(t.shared, 'a.md'), 'utf8'), 'theirs');
  assert.equal(fs.readFileSync(path.join(t.shared, copy), 'utf8'), 'mine');
});

test('실행 중인 방은 건너뛰고, 직접 지운 파일은 서버에서도 지운다', async () => {
  const t = setup({ 'a.md': 'v1' });
  await t.ss.sync(1);
  fs.rmSync(path.join(t.shared, 'a.md'));
  await t.ss.sync(1);
  assert.equal(t.files['a.md'], undefined);
  assert.deepEqual(t.srv.puts[0].map((c) => [c.path, c.baseSha, c.contentBase64]), [['a.md', sha('v1'), null]]); // 지운 파일만 shared.put

  let running = true;
  const ss2 = createSharedSync({ getClient: () => t.srv.client, roomDirOf: () => t.roomDir, isRunning: () => running, watch: () => ({ on() {}, close() {} }) });
  t.files['b.md'] = 'b';
  await ss2.sync(1);
  assert.equal(fs.existsSync(path.join(t.shared, 'b.md')), false);
  running = false;
  await ss2.sync(1);
  assert.equal(fs.existsSync(path.join(t.shared, 'b.md')), true);
});

test('숨김·임시 파일 판정과 충돌 사본 이름', () => {
  assert.deepEqual(['.DS_Store', 'a/.x.swp', 'a.md~', 'a/b.md'].map(_test.junk), [true, true, true, false]);
  const now = new Date(2026, 10, 27, 9, 5, 7);
  assert.equal(_test.conflictName('dir/a.md', now), 'dir/a (내 수정 1127-090507).md');
  // 같은 초에 또 충돌하면 번호를 붙여 앞 사본을 덮지 않는다
  const taken = new Set(['dir/a (내 수정 1127-090507).md', 'dir/a (내 수정 1127-090507-2).md']);
  assert.equal(_test.conflictName('dir/a.md', now, (n) => taken.has(n)), 'dir/a (내 수정 1127-090507-3).md');
});

test('같은 초에 충돌이 두 번 나도 두 번째 수정본이 사라지지 않는다', async () => {
  const t = setup({ 'a.md': 'v1' });
  await t.ss.sync(1);
  mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 27, 9, 5, 7) }); // 두 충돌이 같은 초에 난다
  const copies = [];
  for (const mine of ['mine1', 'mine2']) {
    fs.writeFileSync(path.join(t.shared, 'a.md'), mine);
    t.files['a.md'] = `theirs-${mine}`; // 서버가 또 먼저 고침
    await t.ss.sync(1);
    copies.push(...t.conflicts.splice(0));
  }
  mock.timers.reset();
  assert.deepEqual(copies, ['a (내 수정 1127-090507).md', 'a (내 수정 1127-090507-2).md']);
  assert.deepEqual(copies.map((c) => t.files[c]).sort(), ['mine1', 'mine2']);
});

test('숨김 파일은 받기에서 지우지도, 올리지도, 받지도 않는다', async () => {
  const t = setup({ 'a.md': 'v1', '.obsidian/app.json': '{}' });
  fs.mkdirSync(path.join(t.shared, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(t.shared, '.obsidian/local.json'), 'L'); // 내 숨김 파일
  await t.ss.sync(1);
  assert.equal(fs.readFileSync(path.join(t.shared, '.obsidian/local.json'), 'utf8'), 'L'); // 지우지 않는다
  assert.equal(fs.existsSync(path.join(t.shared, '.obsidian/app.json')), false); // 서버의 숨김 파일은 받지 않는다
  fs.writeFileSync(path.join(t.shared, '.DS_Store'), 'x');
  await t.ss.sync(1);
  assert.deepEqual(t.srv.uploads, []);
  assert.equal(t.files['.DS_Store'], undefined);
});

test('올리는 중에 새로 넣은 파일은 이어지는 받기에서 지워지지 않는다', async () => {
  const t = setup({ 'a.md': 'v1' });
  await t.ss.sync(1);
  fs.writeFileSync(path.join(t.shared, 'a.md'), 'mine');
  const upload = t.srv.client.http.uploadShared;
  t.srv.client.http.uploadShared = async (...args) => { // 올리는 사이 사용자가 파일을 넣는다
    fs.writeFileSync(path.join(t.shared, 'dropped.md'), 'late');
    return upload(...args);
  };
  await t.ss.sync(1);
  assert.equal(fs.readFileSync(path.join(t.shared, 'dropped.md'), 'utf8'), 'late');
  await t.ss.sync(1); // 다음 동기화에서 올라간다
  assert.equal(t.files['dropped.md'], 'late');
});

test('알림이 몰려도 돌고 있는 것 1개 + 기다리는 것 1개로 합치고, 합쳐진 호출도 부른 뒤의 서버 변경을 받는다', async () => {
  const t = setup({ 'a.md': 'v1' });
  await t.ss.sync(1);
  const orig = t.srv.client.http.getManifest;
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  // 첫 sync 는 목록을 받은 뒤 멈춘다 → 그 뒤 온 변경은 다음 sync 가 받아야 한다
  t.srv.client.http.getManifest = async (...a) => { calls++; const m = await orig(...a); if (calls === 1) await gate; return m; };
  const first = t.ss.sync(1);
  while (calls === 0) await new Promise((r) => setImmediate(r));
  t.files['b.md'] = 'b';
  const rest = Array.from({ length: 50 }, () => t.ss.sync(1));
  assert.equal(new Set(rest).size, 1, '기다리는 sync 하나로 합쳐진다');
  assert.notEqual(rest[0], first, '돌고 있는 것에 붙지 않는다');
  release();
  await Promise.all([first, ...rest]);
  assert.equal(calls, 2, '50번 불러도 목록은 2번');
  assert.equal(fs.readFileSync(path.join(t.shared, 'b.md'), 'utf8'), 'b');
});

test('markSynced 로 기록한 기준과 같은 파일은 다시 올리지 않고, forget 은 감시를 닫는다', async () => {
  const roomDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-ss-'));
  const srv = fakeServer({ 'a.md': 'v1' });
  const closed = [];
  const ss = createSharedSync({
    getClient: () => srv.client, roomDirOf: () => roomDir, isRunning: () => false,
    watch: () => ({ on() {}, close() { closed.push(1); } }),
  });
  await ss.sync(1);
  // 실행이 RUN_FINISH 로 r.md 를 올렸다고 치자(서버에도 있음)
  fs.writeFileSync(path.join(roomDir, 'shared', 'r.md'), '결과');
  srv.uploads.length = 0;
  Object.assign(srv.client.http, { getManifest: async () => [{ path: 'a.md', sha256: sha('v1') }, { path: 'r.md', sha256: sha('결과') }] });
  await ss.markSynced(1, new Map([['a.md', sha('v1')], ['r.md', sha('결과')]]));
  await ss.sync(1);
  assert.deepEqual(srv.uploads, [], '실행이 올린 파일을 끝난 뒤 다시 올리지 않는다');
  ss.forget(1);
  assert.equal(closed.length, 1);
});

test('받기 목록을 기다리는 사이 직접 고친 파일은 덮이지 않고 충돌 사본으로 남는다', async () => {
  const t = setup({ 'a.md': 'v1' });
  await t.ss.sync(1);
  t.files['a.md'] = 'v2'; // 서버가 고침
  const orig = t.srv.client.http.getManifest;
  t.srv.client.http.getManifest = async (...a) => { // 올리기 판정이 끝난 뒤, 목록이 오는 사이 사용자가 고친다
    const m = await orig(...a);
    fs.writeFileSync(path.join(t.shared, 'a.md'), 'mine');
    return m;
  };
  await t.ss.sync(1);
  assert.equal(t.conflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(t.shared, t.conflicts[0]), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(path.join(t.shared, 'a.md'), 'utf8'), 'v2');
});

test('forget 뒤 끝난 동기화는 감시를 되살리지 않고, 방을 다시 열면(revive) 다시 감시한다', async () => {
  const roomDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-ss-'));
  const srv = fakeServer({ 'a.md': 'v1' });
  let watches = 0;
  const ss = createSharedSync({
    getClient: () => srv.client, roomDirOf: () => roomDir, isRunning: () => false,
    watch: () => { watches++; return { on() {}, close() {} }; },
  });
  const orig = srv.client.http.getManifest;
  let release;
  const gate = new Promise((r) => { release = r; });
  srv.client.http.getManifest = async (...a) => { const m = await orig(...a); await gate; return m; };
  const job = ss.sync(1);
  const queued = ss.sync(1); // 기다리는 sync
  await new Promise((r) => setImmediate(r));
  ss.forget(1);
  release();
  await Promise.all([job, queued]);
  assert.equal(watches, 0, '나간 방의 감시를 되살리지 않는다');
  await ss.sync(1); // 아직 forget 상태 → 아무것도 안 한다
  assert.equal(watches, 0);
  ss.revive(1);
  await ss.sync(1);
  assert.equal(watches, 1);
});

import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  encodeProjectDir, transcriptPath, roomDirOf, pullRoom, collectChanges, transcriptFile, scanShared, _test,
} from '../main/runner/sync.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const tmps = [];
after(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

let home;
let claudeDir;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-sync-'));
  claudeDir = path.join(home, 'claude-config');
  tmps.push(home);
  process.env.BATON_HOME = path.join(home, 'rooms');
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});

// 서버 상태를 흉내 낸 가짜 http. calls 로 호출 수를 센다
function fakeHttp({ transcript = null, files = {} } = {}) {
  const calls = { transcript: 0, manifest: 0, shared: [] };
  return {
    calls,
    downloadTranscript: async (_id, file) => {
      calls.transcript++;
      if (transcript === null) return false;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, transcript);
      return true;
    },
    getManifest: async () => (calls.manifest++, Object.entries(files).map(([p, c]) => ({ path: p, sha256: sha(c) }))),
    downloadShared: async (_id, p, file) => {
      calls.shared.push(p);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, files[p]);
    },
  };
}

test('encodeProjectDir / roomDirOf', () => {
  assert.equal(encodeProjectDir('/Users/a/.baton/r1'), '-Users-a--baton-r1');
  assert.equal(encodeProjectDir('/Users/가/방_1.x'), '-Users-----1-x');
  assert.equal(roomDirOf(7), path.join(process.env.BATON_HOME, '7'));
  assert.equal(fs.existsSync(roomDirOf(7)), false);
});

test('pull: 대화 원본이 realpath 인코딩 위치에 쓰인다', async () => {
  const real = fs.mkdtempSync(path.join(home, 'real-'));
  const link = path.join(home, 'link');
  fs.symlinkSync(real, link);
  const roomDir = path.join(link, 'room'); // 심볼릭 경로 아래
  fs.mkdirSync(roomDir);
  const http = fakeHttp({ transcript: '{"a":1}\n' });
  await pullRoom({ http, roomId: 1, roomDir, sessionId: '11111111-2222-4333-8444-555555555555' });
  const expected = path.join(claudeDir, 'projects', encodeProjectDir(fs.realpathSync(roomDir)), '11111111-2222-4333-8444-555555555555.jsonl');
  assert.equal(fs.readFileSync(expected, 'utf8'), '{"a":1}\n');
  assert.equal(transcriptPath({ cwd: roomDir, sessionId: '11111111-2222-4333-8444-555555555555' }), expected);
  assert.notEqual(encodeProjectDir(roomDir), encodeProjectDir(fs.realpathSync(roomDir)));
});

test('pull: sessionId 가 없으면 원본을 받지 않고 폴더는 만든다', async () => {
  const http = fakeHttp();
  const roomDir = roomDirOf(1);
  await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  assert.equal(http.calls.transcript, 0);
  assert.ok(fs.existsSync(path.join(roomDir, 'shared')));
});

test('pull: sessionId 가 있는데 서버 원본이 없으면 TRANSCRIPT_MISSING', async () => {
  await assert.rejects(
    pullRoom({ http: fakeHttp({ transcript: null }), roomId: 1, roomDir: roomDirOf(1), sessionId: '11111111-2222-4333-8444-555555555555' }),
    { message: 'TRANSCRIPT_MISSING' },
  );
});

test('pull: 공유 파일 받기, 같은 해시는 건너뛰기', async () => {
  const files = { 'memory/INDEX.md': '# 목차', 'outputs/메모.md': '한글' };
  const http = fakeHttp({ files });
  const roomDir = roomDirOf(1);
  const { snapshot, conflicts } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  const shared = path.join(roomDir, 'shared');
  assert.equal(fs.readFileSync(path.join(shared, 'memory/INDEX.md'), 'utf8'), '# 목차');
  assert.equal(fs.readFileSync(path.join(shared, 'outputs/메모.md'), 'utf8'), '한글');
  assert.deepEqual([...snapshot.entries()], [['memory/INDEX.md', sha('# 목차')], ['outputs/메모.md', sha('한글')]]);
  assert.deepEqual(conflicts, []);
  assert.equal(http.calls.shared.length, 2);
  await pullRoom({ http, roomId: 1, roomDir, sessionId: null, base: snapshot });
  assert.equal(http.calls.shared.length, 2); // 같은 해시는 다시 받지 않는다
});

test('pull: 기준(base)과 같은 로컬 파일만 덮거나 지우고, 기준 뒤에 내가 바꾸거나 새로 만든 파일은 남긴다', async () => {
  const files = { 'a.md': 'a1', 'b.md': 'b1', 'c.md': 'c1', 'd.md': 'd1' };
  const http = fakeHttp({ files });
  const roomDir = roomDirOf(1);
  const { snapshot: base } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  const shared = path.join(roomDir, 'shared');
  fs.writeFileSync(path.join(shared, 'a.md'), '내가 고침'); // 서버는 그대로 → 남긴다
  fs.writeFileSync(path.join(shared, 'new.md'), '새 파일'); // 서버에 없고 기준에도 없다 → 남긴다(올리는 중에 넣은 파일)
  fs.writeFileSync(path.join(shared, 'b.md'), '내가 고침 2'); // 서버도 고쳤다 → 충돌 사본으로 옮기고 서버 것을 받는다
  files['b.md'] = 'b2';
  files['c.md'] = 'c2'; // 내가 안 고친 파일을 서버가 고침 → 덮는다
  delete files['d.md']; // 내가 안 고친 파일을 서버가 지움 → 지운다
  const { snapshot, conflicts } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null, base });
  const read = (p) => fs.readFileSync(path.join(shared, p), 'utf8');
  assert.equal(read('a.md'), '내가 고침');
  assert.equal(read('new.md'), '새 파일');
  assert.equal(read('b.md'), 'b2');
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /^b \(내 수정 \d{4}-\d{6}\)\.md$/);
  assert.equal(read(conflicts[0]), '내가 고침 2');
  assert.equal(read('c.md'), 'c2');
  assert.equal(fs.existsSync(path.join(shared, 'd.md')), false);
  assert.equal(snapshot.get('a.md'), sha('a1')); // 기준은 서버 내용 그대로 — 내 수정본은 다음 올리기가 올린다
  // 기준이 없으면(처음) 로컬 파일은 아무것도 지우지 않는다
  fs.writeFileSync(path.join(shared, 'stray.md'), 's');
  await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  assert.equal(read('stray.md'), 's');
});

test('pull·collectChanges: 숨김·임시 파일은 받지도, 지우지도, 변경으로 세지도 않는다', async () => {
  const files = { 'a.md': 'a', '.obsidian/app.json': '{}' };
  const http = fakeHttp({ files });
  const roomDir = roomDirOf(1);
  const shared = path.join(roomDir, 'shared');
  fs.mkdirSync(path.join(shared, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(shared, '.obsidian/mine.json'), 'm');
  fs.writeFileSync(path.join(shared, '.DS_Store'), 'x');
  const { snapshot } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null, base: new Map([['.obsidian/mine.json', sha('m')]]) });
  assert.equal(fs.existsSync(path.join(shared, '.obsidian/mine.json')), true); // 기준과 같아도 숨김은 지우지 않는다
  assert.equal(fs.existsSync(path.join(shared, '.obsidian/app.json')), false);
  assert.deepEqual([...snapshot.keys()], ['a.md']);
  fs.writeFileSync(path.join(shared, 'note.md~'), 'n');
  assert.deepEqual(collectChanges({ roomDir, snapshot: new Map([...snapshot, ['.old/x', 'h']]) }), []);
});

test('pull: manifest 에 나쁜 경로가 섞이면 BAD_PATH, 아무것도 쓰지 않는다', async () => {
  const http = fakeHttp({ files: { 'ok.md': 'ok', '../evil': 'x' } });
  const roomDir = roomDirOf(1);
  await assert.rejects(pullRoom({ http, roomId: 1, roomDir, sessionId: null }), { message: 'BAD_PATH' });
  assert.deepEqual(fs.readdirSync(path.join(roomDir, 'shared')), []);
  assert.equal(http.calls.shared.length, 0);
});

test('collectChanges: 큰 파일은 내용을 읽지 않고 big 표시(파일 하나 상한·합계 상한), 지운 파일은 그대로', async () => {
  const roomDir = roomDirOf(1);
  const http = fakeHttp({ files: { 'gone.md': 'g' } });
  const { snapshot } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  const shared = path.join(roomDir, 'shared');
  fs.rmSync(path.join(shared, 'gone.md'));
  fs.writeFileSync(path.join(shared, 'a.bin'), Buffer.alloc(10));
  fs.writeFileSync(path.join(shared, 'b.bin'), Buffer.alloc(60));
  fs.writeFileSync(path.join(shared, 'c.bin'), Buffer.alloc(10));
  fs.writeFileSync(path.join(shared, 'd.bin'), Buffer.alloc(30));
  const out = collectChanges({ roomDir, snapshot, inlineMax: 50, inlineTotal: 45 });
  // a(10) 포함, b(60)는 하나 상한 초과, c(10)·d(30): 합계 45 안에서 c 까지(20), d 는 50 이하지만 합계 초과
  assert.deepEqual(out.map((c) => [c.path, c.big ?? false, c.contentBase64 === undefined ? 'x' : typeof c.contentBase64]), [
    ['a.bin', false, 'string'], ['b.bin', true, 'x'], ['c.bin', false, 'string'], ['d.bin', true, 'x'], ['gone.md', false, 'object'],
  ]);
  assert.equal(out.find((c) => c.path === 'b.bin').file, path.join(shared, 'b.bin'));
  // inlineMax -1 이면 지운 것 말고는 전부 big
  assert.deepEqual(collectChanges({ roomDir, snapshot, inlineMax: -1 }).filter((c) => !c.big).map((c) => c.path), ['gone.md']);
});

test('collectChanges: 상한은 base64 로 늘어난 크기 기준이다', async () => {
  const roomDir = roomDirOf(1);
  const shared = path.join(roomDir, 'shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'a.bin'), Buffer.alloc(30)); // base64 40
  fs.writeFileSync(path.join(shared, 'b.bin'), Buffer.alloc(30));
  const out = collectChanges({ roomDir, snapshot: new Map(), inlineMax: 45, inlineTotal: 70 });
  // 원본 크기로 세면 30+30 ≤ 70 이라 둘 다 실리지만 base64 로는 40+40 > 70 이라 둘째는 big
  assert.deepEqual(out.map((c) => [c.path, !!c.big]), [['a.bin', false], ['b.bin', true]]);
  fs.writeFileSync(path.join(shared, 'c.bin'), Buffer.alloc(36)); // 원본 36 ≤ 45 이지만 base64 48 > 45
  assert.equal(collectChanges({ roomDir, snapshot: new Map(), inlineMax: 45, inlineTotal: 1000 }).find((c) => c.path === 'c.bin').big, true);
});

test('collectChanges: 같은 크기·수정 시각이면 파일을 다시 읽지 않는다(캐시), 바뀌면 다시 읽는다', async () => {
  const roomDir = roomDirOf(1);
  const http = fakeHttp({ files: { 'a.md': 'aaaa' } });
  const { snapshot } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  const f = path.join(roomDir, 'shared', 'a.md');
  fs.utimesSync(f, 1_700_000_000, 1_700_000_000); // 시각을 정수 초로 고정한다
  assert.deepEqual(collectChanges({ roomDir, snapshot }), []);
  // 내용만 몰래 바꾸고(크기·시각 그대로) 변경으로 안 보이면 다시 읽지 않은 것이다
  fs.writeFileSync(f, 'bbbb');
  fs.utimesSync(f, 1_700_000_000, 1_700_000_000);
  assert.deepEqual(collectChanges({ roomDir, snapshot }), []);
  fs.writeFileSync(f, 'cccc'); // 시각이 바뀌면 읽는다
  assert.deepEqual(collectChanges({ roomDir, snapshot }).map((c) => c.path), ['a.md']);
});

test('collectChanges: 수정·추가·삭제', async () => {
  const roomDir = roomDirOf(1);
  const http = fakeHttp({ files: { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' } });
  const { snapshot } = await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  assert.deepEqual(collectChanges({ roomDir, snapshot }), []);
  const shared = path.join(roomDir, 'shared');
  fs.writeFileSync(path.join(shared, 'a.md'), '수정');
  fs.rmSync(path.join(shared, 'b.md'));
  fs.mkdirSync(path.join(shared, 'outputs'));
  fs.writeFileSync(path.join(shared, 'outputs/new.html'), '<p>새</p>');
  const changes = collectChanges({ roomDir, snapshot });
  assert.deepEqual(changes, [
    { path: 'a.md', contentBase64: Buffer.from('수정').toString('base64') },
    { path: 'b.md', contentBase64: null },
    { path: 'outputs/new.html', contentBase64: Buffer.from('<p>새</p>').toString('base64') },
  ]);
});

test('transcriptFile: 원본 파일 경로를 돌려주고, 없으면 TRANSCRIPT_NOT_FOUND', async () => {
  const roomDir = roomDirOf(1);
  const sid = '11111111-2222-4333-8444-555555555555';
  await pullRoom({ http: fakeHttp({ transcript: 'T' }), roomId: 1, roomDir, sessionId: sid });
  const file = transcriptFile({ cwd: roomDir, sessionId: sid });
  assert.equal(file, transcriptPath({ cwd: roomDir, sessionId: sid }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'T');
  assert.throws(() => transcriptFile({ cwd: roomDir, sessionId: '99999999-2222-4333-8444-555555555555' }), { message: 'TRANSCRIPT_NOT_FOUND' });
});

test('세션 ID 가 UUID 가 아니면 BAD_SESSION_ID, 아무것도 쓰지 않는다', async () => {
  const roomDir = roomDirOf(1);
  const evil = '../../../../../tmp/rooms-evil';
  await assert.rejects(
    pullRoom({ http: fakeHttp({ transcript: 'X' }), roomId: 1, roomDir, sessionId: evil }),
    { message: 'BAD_SESSION_ID' },
  );
  assert.throws(() => transcriptPath({ cwd: roomDir, sessionId: 'sess-1' }), { message: 'BAD_SESSION_ID' });
  assert.equal(fs.existsSync('/tmp/rooms-evil.jsonl'), false);
});

test('공유 파일 받기는 동시에 최대 8개, 하나가 실패하면 받는 중인 것이 끝난 뒤에 던진다', async () => {
  const roomDir = roomDirOf(1);
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}.md`, `c${i}`]));
  const http = fakeHttp({ files });
  let now = 0;
  let max = 0;
  const orig = http.downloadShared;
  http.downloadShared = async (...a) => {
    max = Math.max(max, ++now);
    await new Promise((r) => setTimeout(r, 5));
    await orig(...a);
    now--;
  };
  await pullRoom({ http, roomId: 1, roomDir, sessionId: null });
  assert.equal(max, 8);
  assert.equal(http.calls.shared.length, 40);

  // 실패: f3 이 실패해도 이미 받는 중인 것은 끝까지 기다리고, 새로 꺼내지는 않는다
  fs.rmSync(path.join(roomDir, 'shared'), { recursive: true });
  const http2 = fakeHttp({ files });
  let inFlight = 0;
  const orig2 = http2.downloadShared;
  http2.downloadShared = async (id, p, file) => {
    inFlight++;
    await new Promise((r) => setTimeout(r, p === 'f3.md' ? 1 : 20));
    inFlight--;
    if (p === 'f3.md') throw new Error('BOOM');
    await orig2(id, p, file);
  };
  await assert.rejects(pullRoom({ http: http2, roomId: 1, roomDir, sessionId: null }), { message: 'BOOM' });
  assert.equal(inFlight, 0, '던질 때 도는 받기가 없다');
  assert.ok(http2.calls.shared.length < 40, '실패 뒤 새 받기를 시작하지 않는다');
});

test('해시 캐시는 이번에 훑은 경로만 남긴다(지운 파일 항목이 쌓이지 않음)', async () => {
  const shared = path.join(roomDirOf(1), 'shared');
  fs.mkdirSync(shared, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(shared, `x${i}.md`), String(i));
  scanShared(shared);
  assert.equal(_test.hashCaches.get(shared).size, 5);
  for (let i = 0; i < 4; i++) fs.rmSync(path.join(shared, `x${i}.md`));
  scanShared(shared);
  assert.equal(_test.hashCaches.get(shared).size, 1);
});

test('keepTranscript 가 true 면 대화 원본을 받지 않는다', async () => {
  const roomDir = roomDirOf(1);
  const http = fakeHttp({ transcript: 'T' });
  await pullRoom({ http, roomId: 1, roomDir, sessionId: '11111111-2222-4333-8444-555555555555', keepTranscript: () => true });
  assert.equal(http.calls.transcript, 0);
  await pullRoom({ http, roomId: 1, roomDir, sessionId: '11111111-2222-4333-8444-555555555555', keepTranscript: () => false });
  assert.equal(http.calls.transcript, 1);
});

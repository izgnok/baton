import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanName, uniqueName, pastedName, attachFiles, MAX_ATTACH_BYTES } from '../main/attach.js';

test('고유 이름: 겹치면 -2, -3, 확장자 없는 이름도', () => {
  assert.equal(uniqueName('a.png', []), 'a.png');
  assert.equal(uniqueName('a.png', ['a.png']), 'a-2.png');
  assert.equal(uniqueName('a.png', ['a.png', 'a-2.png']), 'a-3.png');
  assert.equal(uniqueName('메모', new Set(['메모'])), '메모-2');
  assert.equal(uniqueName('a.tar.gz', ['a.tar.gz']), 'a.tar-2.gz');
});

test('이름 정리: 공백·경로·숨김 파일', () => {
  assert.equal(cleanName('스크린샷 2026-11-30 오후 1.05.png'), '스크린샷-2026-11-30-오후-1.05.png');
  assert.equal(cleanName('../../etc/passwd'), 'passwd');
  assert.equal(cleanName('.env'), 'env');
  assert.equal(cleanName('  '), '파일');
  assert.equal(cleanName('서버 로그.txt'.normalize('NFD')), '서버-로그.txt'.normalize('NFC')); // 맥 파일 이름은 자모가 분리돼 올 수 있다
});

test('붙여넣은 이미지 이름', () => {
  assert.equal(pastedName(new Date(2026, 10, 30, 14, 5, 9)), '붙여넣은-이미지-20261130-140509.png');
});

function fakeClient(existing = []) {
  const store = new Map(existing.map((p) => [p, Buffer.from('x')]));
  const requests = [];
  return {
    store, requests,
    http: { getManifest: async () => [...store.keys()].map((p) => ({ path: p })) },
    request: async (_type, { changes }) => {
      requests.push(changes);
      for (const c of changes) store.set(c.path, Buffer.from(c.contentBase64, 'base64'));
      return { applied: changes.map((c) => c.path), conflicts: [] };
    },
  };
}

test('파일·붙여넣기 바이트를 inputs/ 에 올린다. 이름은 서버 목록과 겹치지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'));
  try {
    const f = path.join(dir, '보고서 최종.pdf');
    fs.writeFileSync(f, 'pdf');
    const c = fakeClient(['inputs/보고서-최종.pdf', 'memory/a.md']);
    const { paths } = await attachFiles({
      roomId: 1, client: c, now: new Date(2026, 10, 30, 14, 5, 9),
      files: [{ path: f }, { base64: Buffer.from('png').toString('base64') }, { name: 'a.txt', base64: '' }, { name: 'a.txt', base64: '' }],
    });
    assert.deepEqual(paths, ['inputs/보고서-최종-2.pdf', 'inputs/붙여넣은-이미지-20261130-140509.png', 'inputs/a.txt', 'inputs/a-2.txt']);
    assert.equal(c.store.get(paths[0]).toString(), 'pdf');
    assert.equal(c.store.get(paths[1]).toString(), 'png');
    assert.ok(c.requests.every((r) => r.length === 1 && r[0].baseSha === null)); // 한 요청에 파일 하나
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('20MB 넘는 파일은 아무것도 올리지 않고 FILE_TOO_LARGE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'));
  try {
    const big = path.join(dir, 'big.bin');
    fs.writeFileSync(big, Buffer.alloc(MAX_ATTACH_BYTES + 1));
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok');
    const c = fakeClient();
    await assert.rejects(attachFiles({ roomId: 1, client: c, files: [{ path: path.join(dir, 'ok.txt') }, { path: big }] }), { message: 'FILE_TOO_LARGE' });
    await assert.rejects(attachFiles({ roomId: 1, client: c, files: [{ name: 'x', base64: Buffer.alloc(MAX_ATTACH_BYTES + 1).toString('base64') }] }), { message: 'FILE_TOO_LARGE' });
    assert.equal(c.requests.length, 0);
    fs.writeFileSync(big, Buffer.alloc(MAX_ATTACH_BYTES)); // 딱 20MB 는 된다
    assert.deepEqual((await attachFiles({ roomId: 1, client: c, files: [{ path: big }] })).paths, ['inputs/big.bin']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('없는 파일·폴더·빈 목록', async () => {
  const c = fakeClient();
  await assert.rejects(attachFiles({ roomId: 1, client: c, files: [{ path: '/nope/x' }] }), { message: 'NOT_FOUND' });
  await assert.rejects(attachFiles({ roomId: 1, client: c, files: [{ path: os.tmpdir() }] }), { message: 'NOT_A_FILE' });
  await assert.rejects(attachFiles({ roomId: 1, client: c, files: [] }), { message: 'INVALID_INPUT' });
});

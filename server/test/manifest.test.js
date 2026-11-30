import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { listFiles, hashFile } from '@baton/shared/manifest.js';

const dirs = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-manifest-'));
  dirs.push(d);
  return d;
};
const sha = (b) => createHash('sha256').update(b).digest('hex');

test('listFiles 캐시: 크기·수정 시각이 같으면 다시 읽지 않고, 둘 중 하나라도 바뀌면 읽는다', () => {
  const dir = tmp();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'hello');
  fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  const cache = new Map();
  assert.equal(listFiles(dir, { cache })[0].sha256, sha('hello'));
  // 캐시 값을 가짜로 바꿔 두면, 그 값이 나오는 것이 "다시 읽지 않았다"는 증거
  cache.get(file).sha256 = 'fake';
  assert.equal(listFiles(dir, { cache })[0].sha256, 'fake');
  fs.writeFileSync(file, 'hello!'); // 크기가 달라짐
  assert.equal(listFiles(dir, { cache })[0].sha256, sha('hello!'));
  cache.get(file).sha256 = 'fake';
  fs.utimesSync(file, 1_700_000_100, 1_700_000_100); // 수정 시각만 달라짐
  assert.equal(listFiles(dir, { cache })[0].sha256, sha('hello!'));
  // 캐시를 안 주면 매번 읽는다
  assert.equal(listFiles(dir)[0].sha256, sha('hello!'));
});

test('hashFile: 1MB 를 넘는 파일(조각 경계)·빈 파일도 통째로 읽은 값과 같다', () => {
  const dir = tmp();
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, randomBytes(3 * 1024 * 1024 + 123));
  assert.equal(hashFile(big), sha(fs.readFileSync(big)));
  const empty = path.join(dir, 'empty');
  fs.writeFileSync(empty, '');
  assert.equal(hashFile(empty), sha(''));
});

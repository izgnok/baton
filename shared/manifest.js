import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const CHUNK = 1024 * 1024;

/**
 * 파일 sha256. 파일 전체를 메모리에 올리지 않고 1MB 씩 읽는다.
 * cache(경로 → {size, mtimeMs, sha256})가 있으면 크기·수정 시각이 같을 때 다시 읽지 않는다
 * @param {string} file
 * @param {Map<string, {size: number, mtimeMs: number, sha256: string}>} [cache]
 */
export function hashFile(file, cache) {
  const st = fs.statSync(file);
  const hit = cache?.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.sha256;
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(st.size, 1)));
  const fd = fs.openSync(file, 'r');
  try {
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  const sha256 = h.digest('hex');
  cache?.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
  return sha256;
}

/** 이미 알고 있는 sha 를 캐시에 넣는다(방금 스트림으로 쓰면서 계산한 값처럼, 같은 바이트임을 아는 경우만) */
export function rememberHash(cache, file, sha256) {
  const st = fs.statSync(file);
  cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
}

/**
 * 폴더 아래 일반 파일의 상대 경로와 sha256. 심볼릭 링크와 .tmp- 파일은 뺀다
 * @param {string} dir
 * @param {{cache?: Map<string, {size: number, mtimeMs: number, sha256: string}>}} [opts]
 * @returns {{path: string, sha256: string}[]} path 오름차순, 폴더가 없으면 []
 */
export function listFiles(dir, { cache } = {}) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.tmp-')) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else if (e.isFile()) out.push({ path: rel, sha256: hashFile(path.join(d, e.name), cache) });
    }
  };
  walk(dir, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

import fs from 'node:fs';
import path from 'node:path';

export const MAX_ATTACH_BYTES = 2 * 1024 ** 3; // 서버 공유 파일 상한과 같다
const DIR = 'inputs';

/** 채팅 글의 `@inputs/<이름>` 이 끊기지 않게 공백은 -, 경로 구분자·제어문자는 _, 앞의 점(숨김 파일)은 뗀다. 맥 파일 이름의 자모 분리(NFD)는 합친다 */
export function cleanName(name) {
  const base = path.basename(String(name ?? '').normalize('NFC').replace(/\\/g, '/'));
  const out = base.trim().replace(/\s+/g, '-').replace(/[\u0000-\u001f/:]/g, '_').replace(/^\.+/, '');
  return out || '파일';
}

/** 겹치면 이름-2.ext, 이름-3.ext. 확장자가 없으면 이름-2 */
export function uniqueName(name, taken) {
  const used = taken instanceof Set ? taken : new Set(taken);
  if (!used.has(name)) return name;
  const { name: stem, ext } = path.posix.parse(name);
  for (let n = 2; ; n++) {
    const next = `${stem}-${n}${ext}`;
    if (!used.has(next)) return next;
  }
}

/** 붙여넣은 이미지 이름: 붙여넣은-이미지-20261130-140509.png */
export function pastedName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `붙여넣은-이미지-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.png`;
}

/**
 * 파일을 방 공유 폴더 inputs/ 에 올린다. 이름은 서버 목록 기준으로 겹치지 않게 정한다. 파일은 메모리에 올리지 않고 흘려 보낸다
 * @param {{roomId: number, files: {path?: string, name?: string, base64?: string}[],
 *   client: {http: {getManifest: (roomId: number) => Promise<{path: string}[]>,
 *     uploadShared: (roomId: number, path: string, source: string|Buffer, baseSha: string|null) => Promise<{conflict: boolean}>}},
 *   now?: Date, maxBytes?: number}} p
 * @returns {Promise<{paths: string[]}>} `inputs/<이름>` 목록(files 와 같은 순서)
 */
export async function attachFiles({ roomId, files, client, now = new Date(), maxBytes = MAX_ATTACH_BYTES }) {
  if (!Array.isArray(files) || !files.length) throw new Error('INVALID_INPUT');
  // 올리기 전에 전부 검사한다(하나라도 안 되면 아무것도 올리지 않는다)
  const loaded = files.map((f) => {
    let source;
    if (typeof f?.path === 'string') {
      let st;
      try { st = fs.statSync(f.path); } catch { throw new Error('NOT_FOUND'); }
      if (!st.isFile()) throw new Error('NOT_A_FILE');
      if (st.size > maxBytes) throw new Error('FILE_TOO_LARGE');
      source = f.path;
    } else if (typeof f?.base64 === 'string') {
      source = Buffer.from(f.base64, 'base64');
      if (source.length > maxBytes) throw new Error('FILE_TOO_LARGE');
    } else throw new Error('INVALID_INPUT');
    return { name: cleanName(f.name ?? (f.path ? path.basename(f.path) : pastedName(now))), source };
  });

  const taken = new Set((await client.http.getManifest(roomId)).map((f) => f.path).filter((p) => p.startsWith(`${DIR}/`)).map((p) => p.slice(DIR.length + 1).normalize('NFC')));
  const paths = [];
  for (const { name, source } of loaded) { // 파일 하나씩
    const unique = uniqueName(name, taken);
    const { conflict } = await client.http.uploadShared(roomId, `${DIR}/${unique}`, source, null);
    if (conflict) throw new Error('ATTACH_CONFLICT');
    taken.add(unique);
    paths.push(`${DIR}/${unique}`);
  }
  return { paths };
}

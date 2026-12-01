import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeJoin } from '@baton/shared/paths.js';
import { listFiles } from '@baton/shared/manifest.js';
import { batonHome } from '../localConfig.js';

// 공유 폴더마다 sha 캐시(절대 경로 → {size, mtimeMs, sha256}). 크기·수정 시각이 같으면 큰 파일을 다시 읽지 않는다.
// 훑을 때마다 이번에 본 경로만 남겨 새 Map 으로 바꾼다(지운 파일 항목이 쌓이지 않게)
const hashCaches = new Map();

/** 공유 폴더 파일 목록과 sha(숨김·임시 파일 제외) */
export function scanShared(sharedDir) {
  const prev = hashCaches.get(sharedDir) ?? new Map();
  const next = new Map();
  const cache = { get: (k) => { const v = prev.get(k); if (v) next.set(k, v); return v; }, set: (k, v) => next.set(k, v) };
  const files = listFiles(sharedDir, { cache }).filter((f) => !junk(f.path));
  hashCaches.set(sharedDir, next);
  return files;
}

/** 방을 나가거나 지웠을 때 그 방 공유 폴더 캐시를 버린다 */
export const forgetHashes = (roomDir) => hashCaches.delete(path.join(roomDir, 'shared'));

/** 파일 지문(크기·수정 시각). 없으면 null */
export function fileMark(file) {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  return st ? { size: st.size, mtimeMs: st.mtimeMs } : null;
}

/** 실행 결과를 RUN_FINISH 에 실어 보낼 수 있는 파일 하나의 크기 상한과 한 번에 싣는 합계 상한(base64 로 늘어난 크기 기준, 웹소켓 한 메시지 50MB 안에서) */
export const INLINE_MAX = 8 * 1024 * 1024;
export const INLINE_TOTAL = 32 * 1024 * 1024;

// 편집기·Finder 가 만드는 숨김·임시 파일은 동기화하지 않는다(받기에서 지우지도 않는다)
export const junk = (p) => !p || p.split(/[\\/]/).some((s) => s.startsWith('.') || s.endsWith('~'));

/** a/b.md → a/b (내 수정 1127-091530).md. taken(이름) 이 true 면(같은 초에 또 충돌) 끝에 -2, -3 … 을 붙인다 */
export function conflictName(p, now = new Date(), taken = () => false) {
  const pad = (n) => String(n).padStart(2, '0');
  const tag = `내 수정 ${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const { dir, name, ext } = path.posix.parse(p);
  const make = (suffix) => path.posix.join(dir, `${name} (${tag}${suffix})${ext}`);
  let out = make('');
  for (let n = 2; taken(out); n++) out = make(`-${n}`);
  return out;
}

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** claude 가 프로젝트 폴더 이름으로 쓰는 인코딩 */
export function encodeProjectDir(absPath) {
  return absPath.replace(/[^A-Za-z0-9]/g, '-');
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** cwd 에서 claude 가 찾는 대화 원본 위치. 세션 ID 는 다른 멤버가 올린 값이라 UUID 만 받는다 */
export function transcriptPath({ cwd, sessionId, claudeConfigDir = claudeHome() }) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error('BAD_SESSION_ID');
  return path.join(claudeConfigDir, 'projects', encodeProjectDir(fs.realpathSync(cwd)), `${sessionId}.jsonl`);
}

/** 방 작업 폴더 경로(만들지 않는다) */
export function roomDirOf(roomId) {
  return path.join(batonHome(), String(roomId));
}

const DOWNLOADS = 8;

/**
 * 서버의 대화 원본과 공유 파일을 로컬에 맞춘다.
 * base(마지막으로 맞춘 path → sha, 없으면 빈 기준)와 같은 로컬 파일만 덮거나 지운다. 기준 뒤에 로컬에서 바뀌거나 새로 생긴 파일은 남긴다 —
 * 서버도 그 파일을 바꿨으면 내 수정본을 충돌 사본 이름으로 옮기고 서버 것을 받는다. 숨김·임시 파일은 건드리지 않는다
 * keepTranscript(file) 가 true 면 대화 원본을 받지 않는다(로컬이 서버와 같다고 확인된 경우).
 * 로컬 공유 폴더는 서버 목록·대화 원본을 받은 뒤 받기 판정 직전에 훑는다(그 사이 직접 고친 파일을 낡은 목록으로 덮거나 지우지 않게. 해시 캐시가 있어 싸다).
 * 공유 파일 받기는 동시에 DOWNLOADS 개까지
 * @param {{http: {downloadTranscript: (roomId: number, file: string) => Promise<boolean>,
 *   getManifest: (roomId: number) => Promise<{path: string, sha256: string}[]>,
 *   downloadShared: (roomId: number, path: string, file: string) => Promise<void>},
 *   roomId: number, roomDir: string, sessionId?: string|null, base?: Map<string, string>|null,
 *   keepTranscript?: (file: string) => boolean}} p
 * @returns {Promise<{snapshot: Map<string, string>, conflicts: string[]}>} conflicts: 내 수정본을 옮겨 둔 충돌 사본 경로
 */
export async function pullRoom({ http, roomId, roomDir, sessionId, base = null, keepTranscript }) {
  const sharedDir = path.join(roomDir, 'shared');
  fs.mkdirSync(sharedDir, { recursive: true });

  // 경로를 전부 검사한 뒤에 쓴다(대화 원본 포함)
  const all = await http.getManifest(roomId);
  const remote = all.map((f) => ({ ...f, file: safeJoin(sharedDir, f.path) })).filter((f) => !junk(f.path));

  if (sessionId) {
    const file = transcriptPath({ cwd: roomDir, sessionId });
    if (!keepTranscript?.(file) && !await http.downloadTranscript(roomId, file)) throw new Error('TRANSCRIPT_MISSING');
  }
  const local = new Map(scanShared(sharedDir).map((f) => [f.path, f.sha256]));
  const remotePaths = new Set(remote.map((f) => f.path));
  const conflicts = [];
  const todo = [];
  for (const f of remote) {
    const mine = local.get(f.path);
    if (mine === f.sha256) continue;
    if (mine !== undefined && mine !== base?.get(f.path)) { // 기준 뒤에 내가 바꾼 파일
      if (f.sha256 === base?.get(f.path)) continue; // 서버는 그대로 → 내 수정본을 두고 다음 올리기 때 올린다
      // 아직 안 받은 서버 파일 이름과도 겹치지 않게
      const copy = conflictName(f.path, new Date(), (n) => remotePaths.has(n) || fs.existsSync(safeJoin(sharedDir, n)));
      fs.renameSync(f.file, safeJoin(sharedDir, copy));
      conflicts.push(copy);
    }
    todo.push(f);
  }
  // 하나가 실패하면 새로 꺼내지 않고, 받는 중인 것이 다 끝난 뒤 던진다(던진 뒤에도 쓰는 받기가 남지 않게)
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < todo.length) {
      const f = todo[next++];
      try { await http.downloadShared(roomId, f.path, f.file); } catch (e) { failed = true; throw e; }
    }
  };
  const done = await Promise.allSettled(Array.from({ length: Math.min(DOWNLOADS, todo.length) }, worker));
  const bad = done.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  for (const [p, sha] of local) {
    if (!remotePaths.has(p) && base?.get(p) === sha) fs.rmSync(safeJoin(sharedDir, p), { force: true });
  }
  return { snapshot: new Map(remote.map((f) => [f.path, f.sha256])), conflicts };
}

/**
 * 마지막으로 맞춘 내용(snapshot)과 달라진 공유 파일 목록. 삭제는 contentBase64 null.
 * 파일 하나가 inlineMax 를 넘거나 합계가 inlineTotal 을 넘으면 내용을 읽지 않고 {path, big: true, file}(절대 경로)로 돌려준다 —
 * 호출한 쪽이 uploadShared 로 흘려 올린다
 * files: 방금 훑은 목록(scanShared). 없으면 여기서 훑는다
 * @param {{roomDir: string, snapshot: Map<string, string>, inlineMax?: number, inlineTotal?: number, files?: {path: string, sha256: string}[]}} p
 */
export function collectChanges({ roomDir, snapshot, inlineMax = INLINE_MAX, inlineTotal = INLINE_TOTAL, files }) {
  const sharedDir = path.join(roomDir, 'shared');
  const now = files ?? scanShared(sharedDir);
  const changes = [];
  let inlined = 0;
  for (const f of now) {
    if (snapshot.get(f.path) === f.sha256) continue;
    const file = safeJoin(sharedDir, f.path);
    const size = Math.ceil(fs.statSync(file).size / 3) * 4; // base64 로 늘어난 크기
    if (size > inlineMax || inlined + size > inlineTotal) {
      changes.push({ path: f.path, big: true, file });
    } else {
      inlined += size;
      changes.push({ path: f.path, contentBase64: fs.readFileSync(file).toString('base64') });
    }
  }
  const present = new Set(now.map((f) => f.path));
  for (const p of snapshot.keys()) if (!junk(p) && !present.has(p)) changes.push({ path: p, contentBase64: null });
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 로컬 대화 원본 파일 경로. 없으면 TRANSCRIPT_NOT_FOUND */
export function transcriptFile({ cwd, sessionId, claudeConfigDir }) {
  const file = transcriptPath({ cwd, sessionId, claudeConfigDir });
  if (!fs.existsSync(file)) throw new Error('TRANSCRIPT_NOT_FOUND');
  return file;
}

export const _test = { hashCaches };

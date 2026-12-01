import fs from 'node:fs';
import path from 'node:path';
import { MSG } from '@baton/shared/protocol.js';
import { pullRoom, collectChanges, scanShared, forgetHashes, junk, conflictName } from './runner/sync.js';

const SNAP = 'shared-synced.json'; // 마지막으로 서버와 맞춘 내용(path → sha). 직접 고친 파일을 가려내는 기준

/**
 * 방 공유 폴더 동기화: 직접 고친 파일 올리기 → 서버 내용 받기 → 폴더 감시
 * @param {{getClient: () => any, roomDirOf: (roomId: number) => string, isRunning: (roomId: number) => boolean,
 *   onConflict?: (roomId: number, paths: string[]) => void, watch?: typeof fs.watch, debounceMs?: number}} deps
 */
export function createSharedSync({ getClient, roomDirOf, isRunning, onConflict = () => {}, watch = fs.watch, debounceMs = 1500 }) {
  const chains = new Map(); // roomId → 진행 중인 작업(방마다 하나씩 차례로)
  const waiting = new Map(); // roomId → 줄에서 기다리는(아직 시작 안 한) sync. 알림이 몰려도 돌고 있는 것 1개 + 기다리는 것 1개로 합친다
  const busy = new Set();
  const forgotten = new Set(); // 나가거나 지운 방. 다시 열기(revive) 전에는 동기화·감시를 하지 않는다
  const watchers = new Map();
  const timers = new Map();
  let closed = false;

  const snapFile = (roomId) => path.join(roomDirOf(roomId), SNAP);
  function loadSnap(roomId) {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(snapFile(roomId), 'utf8')))); } catch { return null; }
  }
  const saveSnap = (roomId, snap) => fs.writeFileSync(snapFile(roomId), JSON.stringify(Object.fromEntries(snap)));

  const serial = (roomId, fn) => {
    const next = (chains.get(roomId) ?? Promise.resolve()).catch(() => {}).then(fn);
    chains.set(roomId, next);
    const clean = () => { if (chains.get(roomId) === next) chains.delete(roomId); }; // 마지막 작업이 끝나면 항목을 비운다
    next.then(clean, clean);
    return next;
  };

  /**
   * 마지막 동기화 뒤 직접 고친 파일을 서버에 올린다. 누가 먼저 고쳤으면 내 수정본을 다른 이름으로 올린다.
   */
  async function pushLocal(roomId) {
    const client = getClient();
    const snap = loadSnap(roomId);
    if (!client || !snap) return; // 처음 받는 방은 올릴 기준이 없다
    const roomDir = roomDirOf(roomId);
    const shared = path.join(roomDir, 'shared');
    const files = scanShared(shared); // 숨김·임시 파일은 거른다
    // inlineMax -1: 내용은 읽지 않고 파일마다 흘려 올린다. 지운 파일(big 아님)만 작은 메시지로 보낸다
    const changes = collectChanges({ roomDir, snapshot: snap, inlineMax: -1, files });
    if (!changes.length) return;
    const removed = changes.filter((c) => !c.big).map((c) => ({ path: c.path, baseSha: snap.get(c.path) ?? null, contentBase64: null }));
    // 내가 지운 파일을 남이 고쳤으면 그쪽을 살린다(충돌이어도 아무것도 안 한다)
    if (removed.length) await client.request(MSG.SHARED_PUT, { roomId, changes: removed });
    const kept = [];
    for (const c of changes.filter((x) => x.big)) {
      const { conflict } = await client.http.uploadShared(roomId, c.path, c.file, snap.get(c.path) ?? null);
      if (!conflict) continue;
      const copy = conflictName(c.path, new Date(), (n) => fs.existsSync(path.join(shared, n)));
      fs.renameSync(c.file, path.join(shared, copy));
      await client.http.uploadShared(roomId, copy, path.join(shared, copy), null);
      kept.push(copy);
    }
    if (kept.length) onConflict(roomId, kept);
  }

  function startWatch(roomId) {
    if (closed || forgotten.has(roomId) || watchers.has(roomId)) return; // 닫은 뒤에 끝난 동기화가 감시를 새로 열지 않게
    try {
      const w = watch(path.join(roomDirOf(roomId), 'shared'), { recursive: true }, (_ev, name) => {
        if (busy.has(roomId) || isRunning(roomId) || junk(String(name ?? ''))) return;
        clearTimeout(timers.get(roomId));
        timers.set(roomId, setTimeout(() => { sync(roomId).catch((e) => console.error('공유 파일 동기화 실패', e)); }, debounceMs));
      });
      w.on('error', () => { watchers.delete(roomId); });
      watchers.set(roomId, w);
    } catch { /* 감시를 못 해도 방 열기·목록 때 맞춘다 */ }
  }

  /**
   * 올리기 → 받기 → 감시. 이 PC 에서 그 방의 Claude 가 실행 중이면 건너뛴다(작업 중인 파일 보호).
   * 기다리는 sync 가 있으면 그 약속을 같이 돌려준다(그 sync 는 부른 시점 뒤에 시작하므로 부른 쪽의 변경을 본다)
   */
  function sync(roomId) {
    if (forgotten.has(roomId)) return Promise.resolve();
    if (waiting.has(roomId)) return waiting.get(roomId);
    const job = serial(roomId, async () => {
      waiting.delete(roomId);
      const client = getClient();
      if (!client || isRunning(roomId) || forgotten.has(roomId)) return;
      busy.add(roomId);
      try {
        await pushLocal(roomId);
        const roomDir = roomDirOf(roomId);
        const { snapshot, conflicts } = await pullRoom({ http: client.http, roomId, roomDir, base: loadSnap(roomId) });
        saveSnap(roomId, snapshot);
        if (conflicts.length) onConflict(roomId, conflicts);
      } finally {
        busy.delete(roomId);
      }
      if (forgotten.has(roomId)) forgetHashes(roomDirOf(roomId)); // 돌던 사이 방을 나갔으면 해시 캐시도 다시 버린다
      else startWatch(roomId);
    });
    waiting.set(roomId, job);
    return job;
  }

  return {
    sync,
    /** 마지막으로 서버와 맞춘 내용(path → sha). 처음이면 null — 실행의 받기가 직접 고친 파일을 덮지 않는 기준 */
    baseOf: (roomId) => loadSnap(roomId),
    /** Claude 실행 직전: 실행이 공유 폴더를 서버 내용으로 덮기 전에 직접 고친 것을 올린다 */
    pushLocal: (roomId) => serial(roomId, () => pushLocal(roomId)),
    /** 실행이 서버에 올린 결과까지 반영한 기준을 기록한다(RUN_FINISH 성공 뒤에만). 끝난 뒤 sync 가 같은 파일을 다시 올리지 않게 */
    markSynced: (roomId, snap) => serial(roomId, () => saveSnap(roomId, snap)),
    /** 방을 나가거나 지웠을 때: 감시·대기 타이머·해시 캐시를 닫는다 */
    forget(roomId) {
      forgotten.add(Number(roomId));
      waiting.delete(roomId);
      watchers.get(roomId)?.close();
      watchers.delete(roomId);
      clearTimeout(timers.get(roomId));
      timers.delete(roomId);
      forgetHashes(roomDirOf(roomId));
    },
    /** 방을 다시 열었을 때: forget 으로 멈춘 동기화·감시를 푼다 */
    revive: (roomId) => { forgotten.delete(Number(roomId)); },
    close() {
      closed = true;
      for (const w of watchers.values()) w.close();
      for (const t of timers.values()) clearTimeout(t);
      watchers.clear();
    },
  };
}

export const _test = { junk, conflictName };

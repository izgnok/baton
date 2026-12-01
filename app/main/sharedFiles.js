import fs from 'node:fs';
import path from 'node:path';
import { safeJoin } from '@baton/shared/paths.js';
import { roomDirOf } from './runner/sync.js';
import { createSharedSync } from './sharedSync.js';
import { attachFiles as uploadFiles } from './attach.js';

const PREVIEW_MAX = 50 * 1024 * 1024;

/**
 * 방 공유 파일: 내 PC 폴더(~/.baton/<방>/shared) 동기화 배선과 화면의 공유 파일 목록·열기·읽기·첨부
 * @param {object} ctx createService 가 만든 공유 상태(service.js 참고)
 */
export function createSharedFiles(ctx) {
  // 이 PC 에서 그 방의 Claude 가 실행 중이면 작업 중인 파일을 덮어쓰지 않게 건너뛴다
  const sharedSync = createSharedSync({
    getClient: () => ctx.client,
    roomDirOf,
    isRunning: (roomId) => ctx.runningRooms.has(roomId),
    onConflict: (roomId, paths) => ctx.toRenderer('rooms:event', { type: 'local.sharedConflict', roomId, paths }),
  });
  const syncShared = (roomId) => sharedSync.sync(Number(roomId));
  const sharedDirOf = (roomId) => path.join(roomDirOf(Number(roomId)), 'shared');

  return {
    sharedSync,
    syncShared,
    // 공유 폴더 동기화를 기다리지 않고 공유 파일 목록만 받는다
    listSharedManifest: async ({ roomId }) => {
      if (!ctx.client) throw new Error('NOT_LOGGED_IN');
      return ctx.client.http.getManifest(roomId);
    },
    // 목록은 바로 돌려주고 동기화는 뒤에서 한다(반드시 시작한다 — 미리보기 저장이 이 호출로 올리기를 일으킨다).
    // 새로 올라간 내 파일은 서버의 shared.changed 알림으로 목록이 다시 읽힐 때 뜬다
    listShared: async ({ roomId }) => {
      if (!ctx.client) throw new Error('NOT_LOGGED_IN');
      syncShared(roomId).catch((e) => console.error('공유 파일 받기 실패', e));
      return ctx.client.http.getManifest(roomId);
    },
    // 공유 파일의 경로와 reveal(Finder 에서 보여 주기) 여부를 돌려준다. path 가 없으면 공유 폴더. 여는 일은 앱 쪽
    openShared: async ({ roomId, path: p, reveal = false }) => {
      const dir = sharedDirOf(roomId);
      let target = dir;
      if (p != null) {
        try { target = safeJoin(dir, p); } catch { throw new Error('FORBIDDEN'); }
        if (!fs.existsSync(target)) await syncShared(Number(roomId)).catch(() => {});
      } else fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(target)) throw new Error('NOT_FOUND');
      return { path: target, reveal: !!reveal };
    },
    // 파일을 공유 폴더 inputs/ 에 올리고 올린 경로를 돌려준다. 내 PC 사본은 이어서 받아 맞춘다
    attachFiles: async ({ roomId, files }) => {
      if (!ctx.client) throw new Error('NOT_LOGGED_IN');
      const r = await uploadFiles({ roomId, files, client: ctx.client });
      await syncShared(roomId).catch((e) => console.error('공유 파일 받기 실패', e));
      return r;
    },
    // 미리보기용 읽기. 내 맥 사본이 있으면 그걸 읽고, 50MB 가 넘으면 읽지 않는다(2GB 파일을 통째로 메모리에 올리지 않게)
    readShared: async ({ roomId, path: p }) => {
      if (!ctx.client) throw new Error('NOT_LOGGED_IN');
      let local = null;
      try { local = safeJoin(sharedDirOf(roomId), p); } catch { throw new Error('FORBIDDEN'); }
      const size = fs.statSync(local, { throwIfNoEntry: false })?.size;
      if (size != null) {
        if (size > PREVIEW_MAX) return { tooBig: true, size };
        return { base64: fs.readFileSync(local).toString('base64') };
      }
      return { base64: (await ctx.client.http.getShared(roomId, p)).toString('base64') };
    },
  };
}

import fs from 'node:fs';
import path from 'node:path';
import { MSG } from '@baton/shared/protocol.js';
import { addReadDirs, removeReadDir, setRoomModel, batonHome, setRoomPermission, effectivePermission, disabledMcpOf, setMcpEnabled } from './localConfig.js';
import { listSkills } from './skills.js';
import { login, signup } from './serverClient.js';
import { claudeAuthStatus, claudeLogin, claudeLoginCancel } from './claudeAuth.js';
import { roomDirOf } from './runner/sync.js';
import { listMcp, loginMcp } from './mcpConfig.js';
import { worktreePath, listRepoFiles } from './runner/worktree.js';

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/**
 * 화면(Swift 앱)이 부르는 핸들러 표. 이름 → 함수(인자는 id 를 숫자로 맞춘 객체)
 * @param {object} ctx createService 가 만든 공유 상태(service.js 참고)
 * @param {{runs: object, repos: object, shared: object, sideChats: object, connectClient: () => void,
 *   refreshUsage: (o?: {force?: boolean}) => Promise<boolean>, forgetRoom: (roomId: number) => void}} deps
 */
export function createHandlers(ctx, { runs, repos, shared, sideChats, connectClient, refreshUsage, forgetRoom }) {
  const { roomCache, mcpCache, updateConfig, req, stateOf, applyDisabledMcp } = ctx;

  // 폴더 열기는 방 작업 폴더나 내가 연결한 원본 폴더만 허용한다
  function openableDir(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
    const target = path.resolve(p);
    const inside = (base) => { const rel = path.relative(path.resolve(base), target); return !rel.startsWith('..') && !path.isAbsolute(rel); };
    const linked = Object.values(ctx.config.rooms).flatMap((r) => Object.values(r.repos ?? {})).map((x) => path.resolve(x));
    if (!inside(batonHome()) && !linked.includes(target)) return false;
    try { return fs.statSync(target).isDirectory(); } catch { return false; }
  }

  // 방 작업 폴더가 있으면 그 폴더, 없으면 빈 목록(프로젝트 스킬은 작업 폴더 기준)
  function roomWorkDirs(roomId) {
    const state = roomCache.get(roomId);
    return (state?.repos ?? []).map((r) => worktreePath(roomId, r)).filter(isDir);
  }

  async function authenticate(fn, { serverUrl, ...body }) {
    const { token, user } = await fn(serverUrl, body);
    updateConfig((c) => ({ ...c, serverUrl, token, user }));
    connectClient();
    return user;
  }

  return {
    getConfig: () => ({ serverUrl: ctx.config.serverUrl, loggedIn: !!ctx.config.token, user: ctx.config.user ?? null, hostServer: !!ctx.config.hostServer }),
    setHostServer: ({ on }) => {
      updateConfig((c) => ({ ...c, hostServer: !!on }));
      return { hostServer: ctx.config.hostServer };
    },
    signup: (a) => authenticate(signup, a),
    login: (a) => authenticate(login, a),
    logout: () => {
      updateConfig(({ user, token, ...rest }) => ({ ...rest, token: null }));
      ctx.client?.close();
      ctx.client = null;
      roomCache.clear();
    },
    claudeStatus: () => claudeAuthStatus(),
    claudeLoginCancel: () => ({ canceled: claudeLoginCancel() }),
    claudeLogin: async () => {
      await claudeLogin();
      ctx.claudeCache.at = 0;
      for (const roomId of roomCache.keys()) repos.sendMemberStatus(roomId);
    },
    listRooms: () => req(MSG.ROOM_LIST),
    createRoom: (a) => req(MSG.ROOM_CREATE, a),
    joinRoom: (a) => req(MSG.ROOM_JOIN, a),
    joinPublicRoom: (a) => req(MSG.ROOM_JOIN_PUBLIC, a),
    forkRoom: (a) => req(MSG.ROOM_FORK, a),
    leaveRoom: async (a) => {
      const repoList = (await stateOf(a.roomId).catch(() => null))?.repos ?? [];
      await req(MSG.ROOM_LEAVE, a);
      forgetRoom(a.roomId);
      repos.cleanInBackground(a.roomId, repoList);
    },
    openRoom: async (a) => {
      const data = await req(MSG.ROOM_OPEN, a);
      shared.sharedSync.revive(Number(a.roomId)); // 나갔다 다시 들어온 방은 동기화·감시를 다시 한다
      roomCache.set(a.roomId, data.state);
      repos.autoLink(a.roomId, data.state);
      repos.sendMemberStatus(a.roomId);
      repos.rescanIfMissing();
      shared.syncShared(a.roomId).catch((e) => console.error('공유 파일 받기 실패', e));
      const mine = ctx.config.rooms[a.roomId] ?? {};
      return { ...data, myModel: { model: mine.model ?? '', effort: mine.effort ?? '' }, myPermission: effectivePermission(ctx.config, a.roomId) };
    },
    // 채팅 맨 위에서 이전 기록 더 불러오기: { messages, hasMore }
    loadOlder: ({ roomId, beforeId }) => req(MSG.ROOM_HISTORY, { roomId, beforeId }),
    setRoomModel: ({ roomId, model, effort }) => {
      updateConfig((c) => setRoomModel(c, roomId, model, effort));
    },
    setRoomPermission: ({ roomId, mode }) => {
      updateConfig((c) => setRoomPermission(c, roomId, mode));
    },
    // 커넥터 목록: 캐시를 바로(없으면 null), 새로 읽기는 8초쯤 걸린다. 끈 목록은 이 맥 설정이 기준
    mcpCached: ({ roomId }) => ({ ...(mcpCache.get(roomId) ?? { servers: null, at: 0 }), disabled: disabledMcpOf(ctx.config, roomId) }),
    mcpRefresh: async ({ roomId }) => {
      applyDisabledMcp(roomId); // 끈 상태로 읽어야 목록의 "꺼짐" 이 맞는다
      const servers = await listMcp({ cwd: roomDirOf(roomId) });
      const entry = { servers, at: Date.now() };
      mcpCache.set(roomId, entry);
      return { ...entry, disabled: disabledMcpOf(ctx.config, roomId) };
    },
    // 커넥터 로그인: 브라우저 인증을 연다. 끝나면 화면이 목록을 다시 읽는다
    mcpLogin: ({ roomId, name }) => loginMcp({ cwd: roomDirOf(roomId), name }),
    setMcpEnabled: ({ roomId, name, enabled }) => {
      if (typeof name !== 'string' || !name || typeof enabled !== 'boolean') throw new Error('INVALID_INPUT');
      updateConfig((c) => {
        const next = setMcpEnabled(c, roomId, name, enabled);
        applyDisabledMcp(roomId, next); // 설정 파일에 못 쓰면 바꾼 척하지 않는다(던지면 config 그대로)
        return next;
      });
      return disabledMcpOf(ctx.config, roomId);
    },
    setRoomSettings: (a) => req(MSG.ROOM_SETTINGS, a),
    getUsage: () => ctx.config.usage ?? null,
    refreshUsage: async () => {
      if (!await refreshUsage({ force: true })) throw new Error('USAGE_FAILED');
      return ctx.config.usage;
    },
    checkUpdate: () => ctx.updater.check(),
    applyUpdate: () => ctx.updater.apply(),
    renameRoom: (a) => req(MSG.ROOM_RENAME, a),
    // 사이드바 배치. 서버 메시지의 id 는 요청 번호라 카테고리 대상은 categoryId 로 보낸다
    createCategory: (a) => req(MSG.CATEGORY_CREATE, a),
    updateCategory: ({ id, ...rest }) => req(MSG.CATEGORY_UPDATE, { ...rest, categoryId: id }),
    deleteCategory: ({ id }) => req(MSG.CATEGORY_DELETE, { categoryId: id }),
    placeRoom: (a) => req(MSG.ROOM_PLACE, a),
    stopTask: ({ requestId, taskId }) => req(MSG.TASK_STOP, { requestId, taskId }),
    taskOutput: ({ requestId, taskId }) => req(MSG.TASK_OUTPUT, { requestId, taskId }),
    regenerateInvite: (a) => req(MSG.INVITE_REGENERATE, a),
    deleteRoom: async (a) => {
      const repoList = (await stateOf(a.roomId).catch(() => null))?.repos ?? [];
      await req(MSG.ROOM_DELETE, a);
      forgetRoom(a.roomId);
      repos.cleanInBackground(a.roomId, repoList);
    },
    sendMessage: (a) => req(MSG.CHAT_SEND, a),
    retry: (a) => req(MSG.REQUEST_RETRY, a),
    cancelRequest: (a) => req(MSG.REQUEST_CANCEL, a),
    injectRequest: (a) => req(MSG.REQUEST_INJECT, a),
    sideAsk: (a) => sideChats.ask(a),
    sideStop: (a) => sideChats.stop(a),
    checkRepos: repos.checkRepos,
    listReadDirs: ({ roomId }) => ctx.config.rooms[roomId]?.readDirs ?? [],
    addReadDir: ({ roomId, path: p }) => {
      if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('INVALID_INPUT');
      if (!isDir(p)) throw new Error('NOT_FOUND');
      updateConfig((c) => addReadDirs(c, roomId, [path.resolve(p)]));
      repos.sendMemberStatus(roomId);
      return ctx.config.rooms[roomId].readDirs;
    },
    removeReadDir: ({ roomId, path: p }) => {
      updateConfig((c) => removeReadDir(c, roomId, p));
      repos.sendMemberStatus(roomId);
      return ctx.config.rooms[roomId]?.readDirs ?? [];
    },
    listSkills: ({ roomId } = {}) => listSkills({ workDirs: roomId != null ? roomWorkDirs(roomId) : [] }),
    listRepoFiles: async ({ roomId, query }) => listRepoFiles({ roomId, repos: (await stateOf(roomId)).repos, query }),
    // 열지 않고 열 경로만 돌려준다(여는 일은 앱 쪽)
    openFolder: async ({ path: p }) => {
      if (!openableDir(p)) throw new Error('FORBIDDEN');
      return { path: path.resolve(p) };
    },
    listSharedManifest: shared.listSharedManifest,
    listShared: shared.listShared,
    openShared: shared.openShared,
    attachFiles: shared.attachFiles,
    readShared: shared.readShared,
    answerApproval: runs.answerApproval,
  };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MSG } from '@baton/shared/protocol.js';
import { loadConfig, saveConfig, setRepoPath, addReadDirs, removeReadDir, setRoomModel, effectiveModel, setCodeApplied, batonHome,
  setRoomPermission, effectivePermission, disabledMcpOf, setMcpEnabled } from './localConfig.js';
import { mergeUsage, fetchUsage } from './usage.js';
import { createUpdater } from './updater.js';
import { scanRepos, matchRepo, detectReadDirs } from './repoIndex.js';
import { listSkills } from './skills.js';
import { createServerClient, login, signup, getServerCommit } from './serverClient.js';
import { claudeAuthStatus, claudeLogin, claudeLoginCancel, claudeUpdate } from './claudeAuth.js';
import { cloneRepo as gitClone, preflight, checkRepo, safeDirName } from './runner/preflight.js';
import { runTurn } from './runner/turn.js';
import { roomDirOf } from './runner/sync.js';
import { listMcp, loginMcp, writeDisabledMcp } from './mcpConfig.js';
import { createSharedSync } from './sharedSync.js';
import { attachFiles } from './attach.js';
import { safeJoin } from '@baton/shared/paths.js';
import { worktreePath, removeWorktree, discardWorktree, listRepoFiles, repairWorktree } from './runner/worktree.js';
import { syncRepoCode, updateRoomRef } from './runner/codeSync.js';
import { snapshot as stateSnapshot } from './runner/codeState.js';
import { createRoomTools } from './roomTools.js';
import { createSideChats } from './sideChat.js';
import { addConnectWait } from './stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * 화면(Swift 앱)과 무관한 앱 로직. 코어(core.js)가 stdio 로 감싼다. 화면 알림은 emit, 업데이트 후 다시 켜기는 relaunch 로 밖에 맡긴다
 * pathReady: 로그인 셸 PATH 를 받으면 끝나는 약속(env.js fixPath). git·claude 같은 자식 프로세스를 띄울 수 있는 길
 * (화면 호출·서버 알림·시작 때 백그라운드 작업·창 포커스)은 모두 이 약속 뒤에 돈다. 주면 PATH_FREE 목록 밖 호출만 기다리고, 안 주면 기다리지 않는다
 * @param {{emit: (event: string, payload: any) => void, relaunch: () => void, pathReady?: Promise<unknown>}} p
 */
export function createService({ emit, relaunch, pathReady }) {
  let pathOk = !pathReady;
  pathReady?.then(() => { pathOk = true; }, () => { pathOk = true; });
  // PATH 가 확정되기 전에도 돌려도 되는 것만 감싸지 않는다. 오는 순서는 유지한다(then 은 등록 순서대로 돈다)
  const afterPath = (fn) => (...a) => (pathOk ? fn(...a) : pathReady.then(() => fn(...a)));
  let config;
  let client = null;
  let updater = null;
  const roomCache = new Map(); // roomId → 방 상태
  const pending = new Map(); // 승인 id → {resolve, requestId}
  const runs = new Map(); // requestId → AbortController
  const injectors = new Map(); // requestId → 실행 중인 claude 에 글을 넣는 함수(실행이 끝나면 지운다)
  const controllers = new Map(); // requestId → 실행 중인 claude 에 제어 요청을 보내는 함수
  const runningRooms = new Map(); // roomId → 이 PC 에서 실행 중인 요청 수
  const roomActive = new Map(); // roomId → 이 PC 에서 진행 중인 실행들 {ac, done}. 같은 방 폴더에서 두 실행이 겹치지 않게 하는 데 쓴다
  const transcriptMarks = new Map(); // roomId → 이 맥이 마지막으로 성공시킨 실행의 대화 원본 지문(같으면 다음 실행이 원본을 받지 않는다)

  const toRenderer = (channel, payload) => emit(channel, payload);

  // 설정 바꾸기는 여기 한 곳에서: 내용이 같으면 쓰지 않고, 저장에 실패하면 되돌리고 던진다(바꾼 척하지 않게). 저장했으면 true
  function updateConfig(fn) {
    const prev = config;
    const next = fn(prev);
    if (JSON.stringify(next) === JSON.stringify(prev)) return false;
    config = next;
    try { saveConfig(next); } catch (e) { config = prev; throw e; }
    return true;
  }

  async function req(type, payload) {
    const c = client;
    if (!c) throw new Error('NOT_LOGGED_IN');
    if (!c.connected) { // 연결을 기다린 시간을 느린 호출 기록에 남긴다
      const t0 = performance.now();
      await c.waitConnected();
      addConnectWait(performance.now() - t0);
    }
    return c.request(type, payload);
  }

  // 방 상태만 필요할 때(최근 기록 본문 없이)
  const fetchState = async (roomId) => (await req(MSG.ROOM_STATE_GET, { roomId })).state;

  // 권한 승인 질문을 화면에 띄우고 답을 기다린다
  function askUser({ toolName, input, toolUseId }, { requestId, roomId }) {
    const id = randomUUID();
    return new Promise((resolve) => {
      pending.set(id, { resolve, requestId });
      toRenderer('approval:ask', { id, requestId, roomId, toolName, input, toolUseId });
    });
  }

  function closeApproval(requestId) {
    for (const [id, p] of pending) {
      if (p.requestId !== requestId) continue;
      pending.delete(id);
      p.resolve('deny');
      toRenderer('approval:close', { requestId });
    }
  }

  // 방 작업 폴더의 Claude Code 설정에 이 방에서 끈 커넥터를 쓴다
  const applyDisabledMcp = (roomId, cfg = config) => {
    const dir = roomDirOf(roomId);
    let key = dir;
    try { key = fs.realpathSync(dir); } catch { /* 아직 폴더가 없으면 그대로 */ }
    return writeDisabledMcp({ dir: key, names: disabledMcpOf(cfg, roomId) });
  };
  const mcpCache = new Map(); // roomId → {servers, at}

  async function handleRunStart(runStart) {
    const { requestId, roomId } = runStart;
    const ac = new AbortController(); // 방을 여는 동안 중단 신호가 와도 놓치지 않게 먼저 만든다
    runs.set(requestId, ac);
    runningRooms.set(roomId, (runningRooms.get(roomId) ?? 0) + 1);
    // 서버는 한 방에 한 실행만 배정한다 — 같은 방에 아직 도는 실행이 있으면 서버가 이미 실패 처리한 것이므로 정리하고 끝나기를 기다린 뒤 시작한다
    const olds = [...(roomActive.get(roomId) ?? [])];
    let finished;
    const entry = { ac, done: new Promise((r) => { finished = r; }) };
    if (!roomActive.has(roomId)) roomActive.set(roomId, new Set());
    roomActive.get(roomId).add(entry);
    try {
      for (const o of olds) { o.ac.abort(); await o.done; }
      let state = roomCache.get(roomId);
      if (!state) {
        try {
          state = await fetchState(roomId);
          roomCache.set(roomId, state);
        } catch (e) {
          return void client?.request(MSG.RUN_FAIL, { requestId, reason: e.message }).catch(() => {});
        }
      }
      await runTurn({
        runStart,
        roomState: state,
        roomRepoPaths: config.rooms[roomId]?.repos ?? {},
        client,
        http: client.http,
        askUser: (q) => askUser(q, { requestId, roomId }),
        closeApproval,
        // 미리 준비하던 사본이 있으면 끝나기를 기다린다(같은 사본을 동시에 만들지 않게)
        // 실행이 공유 폴더를 서버 내용으로 덮기 전에 직접 고친 파일부터 올린다. 올리기가 실패하면 실행하지 않는다(내 수정본이 덮이지 않게)
        beforeSync: async () => {
          await Promise.allSettled([...codeSyncs].filter(([k]) => k.startsWith(`${roomId}:`)).map(([, j]) => j));
          await sharedSync.pushLocal(roomId);
        },
        sharedBase: () => sharedSync.baseOf(roomId),
        onSharedSynced: (snap) => sharedSync.markSynced(roomId, snap),
        transcriptMarks,
        lastApplied: config.rooms[roomId]?.code ?? {},
        onCodeApplied: (repoId, snapshot) => setApplied(roomId, repoId, snapshot), // 사본이 맞춰진 서버 스냅샷은 이 맥에만 기록한다
        ensureSource: (repo) => cloneSource(roomId, repo),
        onTool: roomToolsFor(roomId, requestId),
        readDirs: config.rooms[roomId]?.readDirs ?? [],
        repoIndex: config.repoIndex?.repos ?? [],
        ...effectiveModel(config, roomId, state.room), // 개인 선택 → 방 설정 → 내 Claude 설정
        permissionMode: effectivePermission(config, roomId), // 내 선택(이 맥·이 방), 기본 auto
        // 다른 프로세스가 ~/.claude.json 을 덮어썼어도 실행 직전에 끈 커넥터를 다시 맞춘다. 끈 게 없으면 실패해도 그냥 간다
        beforeClaude: () => {
          try { applyDisabledMcp(roomId); } catch (e) { if (disabledMcpOf(config, roomId).length) throw new Error('MCP_CONFIG_FAILED'); }
        },
        onClaudeOutdated: () => { updateClaude('outdated'); },
        onInjectReady: (fn) => injectors.set(requestId, fn),
        onControlReady: (fn) => controllers.set(requestId, fn),
        onRateLimit: (ev) => {
          const usage = mergeUsage(config.usage, ev, Date.now());
          if (!usage) return;
          // 사용률이 그대로면(확인 시각만 바뀜) 설정 파일을 다시 쓰지 않는다. 화면의 확인 시각은 갱신한다
          if (JSON.stringify({ ...usage, updatedAt: 0 }) === JSON.stringify({ ...config.usage, updatedAt: 0 })) config = { ...config, usage };
          else updateConfig((c) => ({ ...c, usage }));
          toRenderer('usage', usage);
        },
        signal: ac.signal,
      });
    } finally {
      runs.delete(requestId);
      injectors.delete(requestId);
      controllers.delete(requestId);
      roomActive.get(roomId)?.delete(entry);
      if (!roomActive.get(roomId)?.size) roomActive.delete(roomId);
      finished();
      const n = (runningRooms.get(roomId) ?? 1) - 1;
      if (n > 0) runningRooms.set(roomId, n); else runningRooms.delete(roomId);
      if (!n) {
        syncShared(roomId).catch(() => {}); // 실행이 올린 결과로 기준(스냅샷)을 다시 맞춘다
        for (const fn of afterRun.get(roomId)?.values() ?? []) fn(); // 실행 중에 온 다른 멤버의 변경·레포 변경
        afterRun.delete(roomId);
      }
    }
  }

  // 서버가 대기 요청을 실행 중인 Claude 에 넣으라고 했다. 실행이 없거나 이미 닫혔으면 ok:false
  function handleInject({ requestId, injectId, text }) {
    let ok = false;
    try { ok = injectors.get(Number(requestId))?.(String(text), `inject-${Number(injectId)}`) === true; } catch { /* 못 넣었다고 알린다 */ }
    client?.request(MSG.RUN_INJECTED, { requestId, injectId, ok }).catch(() => {});
  }

  // 서버가 이 맥에서 도는 Claude 에 제어 요청(작업 멈추기·출력 읽기)을 보내라고 했다
  async function handleControl({ controlId, requestId, subtype, taskId }) {
    const fn = controllers.get(Number(requestId));
    let reply;
    if (!fn) reply = { controlId, ok: false, error: 'NOT_RUNNING' };
    else {
      try { reply = { controlId, ok: true, response: await fn(String(subtype), { task_id: String(taskId) }) }; }
      catch (e) { reply = { controlId, ok: false, error: e?.message ?? 'CONTROL_FAILED' }; }
    }
    client?.request(MSG.RUN_CONTROL_RESULT, reply).catch(() => {});
  }

  function connectClient() {
    client?.close();
    client = null;
    transcriptMarks.clear(); // 다른 서버·계정이면 방 id·버전이 겹칠 수 있다
    if (!config.serverUrl || !config.token) return;
    const c = createServerClient({ serverUrl: config.serverUrl, token: config.token });
    client = c;
    c.on('status', (s) => {
      toRenderer('conn:status', s);
      if (s.connected) getServerCommit(config.serverUrl).then((commit) => updater?.setServerCommit(commit)).catch(() => {});
    });
    c.on('*', afterPath((m) => {
      if (m.type === MSG.ROOM_STATE) {
        const roomId = m.state.room.id;
        const names = (s) => JSON.stringify(s?.repos.map((r) => [r.id, r.name]));
        const prev = roomCache.get(roomId);
        const renamed = names(prev) !== names(m.state);
        roomCache.set(roomId, m.state);
        const linked = autoLink(roomId, m.state);
        if (linked) toRenderer('rooms:event', { type: 'local.repos', roomId });
        if (linked || renamed) sendMemberStatus(roomId);
        rescanIfMissing();
        cloneMissing(roomId, m.state);
        if (prev) onReposChanged(roomId, prev, m.state);
      } else if (m.type === MSG.ROOM_DELETE) forgetRoom(m.roomId);
      // 다른 사람이 공유 파일을 바꿨으면 이 PC 에 받아 둔 방만 다시 맞춘다
      else if (m.type === MSG.SHARED_CHANGED && fs.existsSync(roomDirOf(m.roomId))) {
        // 받은 뒤에 화면에 알린다(먼저 알리면 미리보기·시각화 카드가 옛 로컬 사본을 읽는다)
        return void syncShared(m.roomId).catch((e) => console.error('공유 파일 받기 실패', e)).finally(() => toRenderer('rooms:event', m));
      } else if (m.type === MSG.CODE_CHANGED) onCodeChanged(m);
      if (m.type === MSG.RUN_START) return void handleRunStart(m.runStart);
      if (m.type === MSG.RUN_CANCEL) return void runs.get(Number(m.requestId))?.abort();
      if (m.type === MSG.RUN_INJECT) return void handleInject(m);
      if (m.type === MSG.RUN_CONTROL) return void handleControl(m);
      toRenderer('rooms:event', m);
    }));
  }

  // 레포를 연결하고, 그 위쪽의 CLAUDE.md·.claude 폴더를 함께 읽는 폴더에 넣는다
  function linkLocal(roomId, repoId, localPath) {
    updateConfig((c) => addReadDirs(setRepoPath(c, roomId, repoId, localPath), roomId, detectReadDirs(localPath, os.homedir())));
  }

  // 연결 안 된 방 레포 중 내 PC 레포 목록에 같은 원격 주소가 있는 것을 자동 연결한다. 바뀌었으면 true
  function autoLink(roomId, state) {
    let changed = false;
    for (const repo of state.repos) {
      if (config.rooms[roomId]?.repos?.[repo.id]) continue;
      const found = matchRepo(config.repoIndex, repo.remoteUrl);
      if (!found) continue;
      linkLocal(roomId, repo.id, found);
      changed = true;
    }
    return changed;
  }

  // 사본이 마지막으로 맞춰진 서버 스냅샷을 이 맥 설정에 기록한다(바뀌었을 때만)
  function setApplied(roomId, repoId, snapshot) {
    if ((config.rooms[roomId]?.code?.[repoId] ?? null) === (snapshot ?? null)) return;
    updateConfig((c) => setCodeApplied(c, roomId, repoId, snapshot));
  }

  // ---- 공유 사본 맞추기 ----
  const codeSyncs = new Map(); // `${방}:${레포}` → 줄 끝 작업(같은 레포 맞추기는 하나씩)
  const afterRun = new Map(); // 방 id → Map(작업 이름 → 함수): 이 방이 이 맥에서 실행 중일 때 끝난 뒤로 미룬 일(같은 이름은 마지막 것만)
  const preparing = new Set(); // 사본을 미리 준비하는 중인 `${방}:${레포}` (레포 카드의 받는 중 표시)

  // 이 방이 이 맥에서 실행 중이면(작업 폴더가 실행 시작 때 고정이라 사본을 건드리면 안 된다) 끝난 뒤에, 아니면 바로 한다
  function whenIdle(roomId, name, fn) {
    if (!runningRooms.has(roomId)) return void fn();
    if (!afterRun.has(roomId)) afterRun.set(roomId, new Map());
    afterRun.get(roomId).set(name, fn);
  }

  /**
   * 방 레포 사본을 지금 서버 상태로 맞춘다. background: 알림 때 — 직접 고친 사본이면 합치지 않고 local_changes 로 알린다
   * fresh: 서버에서 방 상태를 다시 받아 쓴다
   */
  function syncCopy(roomId, repoId, { background = false, fresh = false } = {}) {
    const key = `${roomId}:${repoId}`;
    const job = (codeSyncs.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (fresh) roomCache.set(roomId, await fetchState(roomId));
      const repo = (await stateOf(roomId)).repos.find((r) => r.id === repoId);
      const sourcePath = config.rooms[roomId]?.repos?.[repoId];
      if (!repo || !sourcePath) throw new Error('NOT_FOUND');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-code-'));
      try {
        const r = await syncRepoCode({
          http: client.http, roomId, repo, sourcePath, worktree: worktreePath(roomId, repo),
          lastApplied: config.rooms[roomId]?.code?.[repoId] ?? null, tmpDir, background,
        });
        if (r.status === 'ok') setApplied(roomId, repoId, r.snapshot);
        return r;
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
    codeSyncs.set(key, job);
    job.catch(() => {}).finally(() => { if (codeSyncs.get(key) === job) codeSyncs.delete(key); });
    return job;
  }

  // 알림으로 맞춘다. 이 맥에 그 방 사본이 없으면 다음 실행이 만든다. 결과는 화면에 알린다
  async function syncCopyInBackground(roomId, repoId) {
    let status;
    try {
      const repo = (await stateOf(roomId)).repos.find((r) => r.id === repoId);
      if (!repo || !fs.existsSync(worktreePath(roomId, repo))) return;
      // 알림이 방 상태보다 먼저 올 수 있어(기준 브랜치가 바뀐 때) 방 상태를 다시 받아 쓴다
      status = (await syncCopy(roomId, repoId, { background: true, fresh: true })).status;
    } catch (e) {
      console.error('사본 맞추기 실패', e);
      status = 'failed';
    }
    toRenderer('rooms:event', { type: 'local.code', roomId, repoId, status });
  }

  // 다른 멤버가 사본을 바꿨다. 이 방이 이 맥에서 실행 중이면 끝난 뒤에 맞춘다
  function onCodeChanged(m) {
    const roomId = Number(m.roomId);
    const repoId = Number(m.repoId);
    if (m.userId === config.user?.id || !config.rooms[roomId]?.repos?.[repoId]) return; // 내가 올린 것·원본이 없는 레포
    whenIdle(roomId, `sync:${repoId}`, () => syncCopyInBackground(roomId, repoId));
  }

  // 레포가 새로 생기거나 기준 브랜치가 바뀌면 각 맥이 뒤에서 사본을 준비하고, 방에서 빠진 레포는 사본을 치운다.
  // 요청한 맥도 같은 경로다(서버는 방 상태를 알린 뒤 방 도구 응답을 보낸다) — 실행 중이면 끝난 뒤
  function onReposChanged(roomId, prev, state) {
    if (process.env.BATON_SCREENSHOT) return;
    const before = new Map(prev.repos.map((r) => [r.id, r]));
    for (const repo of state.repos) {
      if (before.get(repo.id)?.baseBranch !== repo.baseBranch) whenIdle(roomId, `prepare:${repo.id}`, () => prepareCopy(roomId, repo.id));
    }
    const left = prev.repos.filter((r) => !state.repos.some((x) => x.id === r.id));
    if (left.length) whenIdle(roomId, `drop:${left.map((r) => r.id)}`, () => dropCopies(roomId, left));
  }

  // 방 레포 사본을 만들고 서버 코드 상태로 맞춘다. 원본을 자동으로 받는 중이면 끝난 뒤. 실패해도 다음 실행이 다시 한다
  async function prepareCopy(roomId, repoId) {
    const key = `${roomId}:${repoId}`;
    await cloneChain.catch(() => {});
    if (!config.rooms[roomId]?.repos?.[repoId]) return; // 원본이 없고 자동으로도 못 받는 환경
    preparing.add(key);
    toRenderer('rooms:event', { type: 'local.repos', roomId });
    let status = 'ok';
    try {
      status = (await syncCopy(roomId, repoId, { fresh: true })).status;
    } catch (e) {
      if (e.message === 'NOT_FOUND') return; // 그 사이 빠진 레포
      console.error('사본 준비 실패', e);
      status = 'failed';
    } finally {
      preparing.delete(key);
      toRenderer('rooms:event', { type: 'local.repos', roomId });
    }
    if (status !== 'ok') toRenderer('rooms:event', { type: 'local.code', roomId, repoId, status });
  }

  // 방에서 빠진 레포의 사본 폴더와 원본의 사본 등록·이름표를 지운다. 서버에 올리지 않은 변경이 있으면 남기고 알린다
  async function dropCopies(roomId, repos) {
    const kept = [];
    for (const repo of repos) {
      await codeSyncs.get(`${roomId}:${repo.id}`)?.catch(() => {});
      try {
        await removeCopyOf(roomId, repo);
        await updateRoomRef({ sourcePath: config.rooms[roomId]?.repos?.[repo.id], roomId, repoId: repo.id, snapshot: null });
      } catch (e) {
        kept.push({ repoId: repo.id, name: repo.name, path: worktreePath(roomId, repo), reason: e.reason ?? 'FAILED' });
      }
    }
    if (kept.length) toRenderer('rooms:event', { type: 'local.worktreesKept', roomId, kept });
  }

  // ---- 방 도구(Claude 가 방 설정을 바꾸는 MCP 도구) ----
  // 사본 폴더를 지운다. 서버에 올리지 않은 변경(마지막으로 맞춘 상태와 다른 내용)이 있으면 던진다
  async function removeCopy(roomId, repoId) {
    const repo = (await stateOf(roomId)).repos.find((r) => r.id === repoId);
    if (repo) await removeCopyOf(roomId, repo);
  }

  async function removeCopyOf(roomId, repo) {
    const repoId = repo.id;
    const wt = worktreePath(roomId, repo);
    const last = config.rooms[roomId]?.code?.[repoId] ?? null;
    if (fs.existsSync(wt)) {
      const sourcePath = config.rooms[roomId]?.repos?.[repoId];
      const read = () => stateSnapshot({ worktree: wt, base: `origin/${repo.baseBranch}`, prev: last });
      // 원본 폴더를 옮겨 사본이 깨졌으면 고쳐 보고, 그래도 못 읽으면 "올리지 않은 변경"이라고 하지 않고 읽지 못했다고 알린다
      let s = await read().catch(() => null);
      if (!s && await repairWorktree({ sourcePath, worktreePath: wt })) s = await read().catch(() => null);
      if (!s) throw Object.assign(new Error('이 맥 사본을 읽지 못했어요(원본 폴더를 옮겼거나 사본이 깨졌을 수 있어요). 사본 폴더를 직접 확인해 주세요'), { reason: 'FAILED' });
      if (last ? !s.same : !s.empty) throw Object.assign(new Error('이 맥 사본에 서버에 올리지 않은 변경이 있어요. 먼저 실행을 한 번 더 하거나 push 해 주세요'), { reason: 'DIRTY' });
    }
    await discardWorktree({ sourcePath: config.rooms[roomId]?.repos?.[repoId], worktreePath: wt });
    setApplied(roomId, repoId, null);
  }

  function roomToolsFor(roomId, requestId) {
    const tools = createRoomTools({
      roomId,
      requestId,
      client,
      getState: () => roomCache.get(roomId),
      repoIndex: config.repoIndex?.repos ?? [],
      getSource: (repoId) => config.rooms[roomId]?.repos?.[repoId],
      setSource: (repoId, localPath) => { linkLocal(roomId, repoId, localPath); sendMemberStatus(roomId); toRenderer('rooms:event', { type: 'local.repos', roomId }); },
      worktreeOf: (repo) => worktreePath(roomId, repo),
      syncRepo: (repoId) => syncCopy(roomId, repoId, { fresh: true }),
      removeCopy: (repoId) => removeCopy(roomId, repoId),
    });
    // 레포를 정하거나 뺀 도구는 성공하면 그 문구를 채팅에 한 줄 남긴다
    return async (name, input) => {
      const text = await tools(name, input);
      if (name === 'room_set_repo' || name === 'room_remove_repo') {
        client?.request(MSG.RUN_EVENT, { requestId, event: { type: 'rooms_repo_set', text } }).catch(() => {});
      }
      return text;
    };
  }

  // ---- 자동 clone ----
  const cloneFailed = new Set(); // 실패한 `${방}:${레포}:${원격}` (앱을 다시 켜기 전까지 자동으로는 다시 안 한다. 실행 때는 다시 시도한다)
  const cloneQueued = new Set();
  const cloning = new Set(); // 지금 받는 중인 `${방}:${레포}` (레포 카드의 받는 중 표시)
  let cloneChain = Promise.resolve(); // 한 번에 하나

  // 내 PC 에서 찾은 같은 원격의 레포가 있으면 그것을, 없으면 받아서 이 방 레포에 연결한다
  async function cloneSource(roomId, repo) {
    let localPath = matchRepo(config.repoIndex, repo.remoteUrl);
    if (!localPath) {
      const key = `${roomId}:${repo.id}`;
      cloning.add(key);
      toRenderer('rooms:event', { type: 'local.repos', roomId });
      try {
        localPath = await gitClone({ remoteUrl: repo.remoteUrl, branch: repo.baseBranch, name: repo.name });
      } catch (e) {
        // 다른 방에서 이미 받아 둔 폴더면 그대로 쓴다
        const dest = path.join(batonHome(), 'repos', safeDirName(repo.name));
        if (e.message !== 'DEST_EXISTS' || !(await checkRepo({ localPath: dest, remoteUrl: repo.remoteUrl })).ok) {
          cloning.delete(key);
          toRenderer('rooms:event', { type: 'local.repos', roomId });
          throw e;
        }
        localPath = dest;
      }
      cloning.delete(key);
      config = { ...config, repoIndex: { scannedAt: config.repoIndex?.scannedAt ?? 0, repos: [...(config.repoIndex?.repos ?? []), { path: localPath, name: repo.name, remoteUrl: repo.remoteUrl }] } };
    }
    linkLocal(roomId, repo.id, localPath);
    sendMemberStatus(roomId);
    toRenderer('rooms:event', { type: 'local.repos', roomId });
    return localPath;
  }

  // 연결 안 됐고 내 PC 레포 목록에도 없는 방 레포는 백그라운드로 받는다(rescanIfMissing 과 같은 조건)
  function cloneMissing(roomId, state) {
    if (process.env.BATON_SCREENSHOT || process.env.BATON_NO_BACKGROUND) return;
    for (const repo of state.repos) {
      const key = `${roomId}:${repo.id}:${repo.remoteUrl}`;
      if (config.rooms[roomId]?.repos?.[repo.id] || matchRepo(config.repoIndex, repo.remoteUrl) || cloneFailed.has(key) || cloneQueued.has(key)) continue;
      cloneQueued.add(key);
      cloneChain = cloneChain.then(async () => {
        await scanning?.catch(() => {}); // 레포 찾기가 끝나면 이미 있는 레포가 연결될 수 있다
        if (config.rooms[roomId]?.repos?.[repo.id]) return;
        try { await cloneSource(roomId, repo); } catch (e) { cloneFailed.add(key); console.error(`레포 받기 실패: ${repo.name}`, e); }
      }).finally(() => cloneQueued.delete(key));
    }
  }

  let claudeCache = { at: 0, ok: false };
  async function claudeLoggedIn() {
    if (Date.now() - claudeCache.at > 60000) claudeCache = { at: Date.now(), ok: !!(await claudeAuthStatus().catch(() => null))?.loggedIn };
    return claudeCache.ok;
  }

  // 내 연결 요약(레포 이름·함께 읽는 폴더 마지막 이름·Claude 로그인)을 서버에 알린다. 전체 경로는 보내지 않는다
  async function sendMemberStatus(roomId) {
    const state = roomCache.get(roomId);
    if (!state || !client) return;
    const room = config.rooms[roomId] ?? {};
    const status = {
      repos: state.repos.filter((r) => room.repos?.[r.id]).map((r) => r.name),
      readDirs: (room.readDirs ?? []).map((d) => path.basename(d)),
      claude: await claudeLoggedIn(),
    };
    client.request(MSG.MEMBER_STATUS, { roomId, status }).catch(() => {});
  }

  let scanning = null;
  function rescan() {
    scanning ??= (async () => {
      const repos = await scanRepos({});
      updateConfig((c) => ({ ...c, repoIndex: { scannedAt: Date.now(), repos } }));
      for (const [roomId, state] of roomCache) {
        if (autoLink(roomId, state)) toRenderer('rooms:event', { type: 'local.repos', roomId });
        sendMemberStatus(roomId);
      }
      return config.repoIndex;
    })().finally(() => { scanning = null; });
    return scanning;
  }

  // 방 공유 파일을 내 PC 폴더(~/.baton/<방>/shared)에 받아 둔다.
  // 이 PC 에서 그 방의 Claude 가 실행 중이면 작업 중인 파일을 덮어쓰지 않게 건너뛴다
  const sharedSync = createSharedSync({
    getClient: () => client,
    roomDirOf,
    isRunning: (roomId) => runningRooms.has(roomId),
    onConflict: (roomId, paths) => toRenderer('rooms:event', { type: 'local.sharedConflict', roomId, paths }),
  });
  const syncShared = (roomId) => sharedSync.sync(Number(roomId));

  // 사용량: 실행 때 오는 값 외에도 `claude -p /usage`(모델 호출 없음)로 5분마다·창으로 돌아올 때(1분에 한 번까지) 읽는다
  // Claude Code 업데이트(동시에 한 번만). 바뀌었거나, 오래돼 실패한 경우엔 결과를 화면에 알린다
  let claudeUpdating = null;
  function updateClaude(reason) {
    claudeUpdating ??= claudeUpdate().then((r) => {
      claudeCache = { at: 0, ok: false }; // 로그인 상태도 다시 읽게
      if (r.updated || reason === 'outdated') emit('claude:update', { ...r, reason });
      return r;
    }).finally(() => { claudeUpdating = null; });
    return claudeUpdating;
  }

  let usageAt = 0;
  // force: 화면의 새로고침 버튼(1분 제한 없이 바로). 못 읽으면 false
  async function refreshUsage({ force = false } = {}) {
    if (process.env.BATON_SCREENSHOT || process.env.BATON_NO_BACKGROUND) return false;
    if (!force && Date.now() - usageAt < 60000) return false;
    usageAt = Date.now();
    const found = await fetchUsage().catch(() => undefined);
    if (!found) return false;
    updateConfig((c) => ({ ...c, usage: { ...c.usage, ...found, updatedAt: Date.now() } }));
    toRenderer('usage', config.usage);
    return true;
  }
  const sharedDirOf = (roomId) => path.join(roomDirOf(Number(roomId)), 'shared');
  const PREVIEW_MAX = 50 * 1024 * 1024;

  // 연결 안 된 방 레포가 있으면 홈 아래를 다시 찾는다(앱을 켠 뒤 clone 하거나 옮긴 레포). 1분에 한 번까지
  function rescanIfMissing() {
    if (process.env.BATON_SCREENSHOT || process.env.BATON_NO_BACKGROUND || scanning || Date.now() - (config.repoIndex?.scannedAt ?? 0) < 60000) return;
    const missing = [...roomCache].some(([roomId, st]) => st.repos.some((r) => !config.rooms[roomId]?.repos?.[r.id]));
    if (missing) rescan().catch((e) => console.error('레포 찾기 실패', e));
  }

  // 레포 카드가 쓰는 값만: 원본 연결(localPath·block), 사본 존재, 받는 중
  async function checkRepos({ roomId }) {
    let state = roomCache.get(roomId);
    if (!state) {
      state = await fetchState(roomId);
      roomCache.set(roomId, state);
    }
    const res = await preflight(state.repos, config.rooms[roomId]?.repos ?? {});
    const results = res.results.map((r) => {
      const wt = worktreePath(roomId, state.repos.find((x) => x.id === r.repoId));
      return {
        repoId: r.repoId, localPath: r.localPath, worktreePath: wt, worktreeExists: fs.existsSync(wt),
        ...(r.block && { block: r.block }), ...((cloning.has(`${roomId}:${r.repoId}`) || preparing.has(`${roomId}:${r.repoId}`)) && { cloning: true }),
      };
    });
    return { results };
  }

  const stateOf = async (roomId) => roomCache.get(roomId) ?? await fetchState(roomId);
  // 사이드 채팅: 방 세션을 갈라 이 맥에서만 읽기 전용으로 묻는다(서버로 보내지 않음)
  const sideChats = createSideChats({
    emit: toRenderer,
    getHttp: () => { if (!client) throw new Error('NOT_CONNECTED'); return client.http; },
    roomDirOf,
    isRunning: (roomId) => runningRooms.has(roomId),
    stateOf,
    modelOf: (roomId, state) => effectiveModel(config, roomId, state?.room),
  });

  // 나가거나 지운 방: 캐시·감시·사이드 채팅을 버린다(나간 방에 상태 알림·홈 훑기가 계속 가지 않게)
  function forgetRoom(roomId) {
    roomCache.delete(roomId);
    mcpCache.delete(roomId);
    transcriptMarks.delete(roomId);
    sideChats.forget(roomId);
    sharedSync.forget(roomId);
  }

  // 방 레포들의 작업 폴더를 지운다. 안 올린 변경이 있어 남긴 것만 목록으로 돌려준다
  async function cleanWorktrees(roomId, repos) {
    const kept = [];
    for (const repo of repos) {
      const wt = worktreePath(roomId, repo);
      const sourcePath = config.rooms[roomId]?.repos?.[repo.id];
      try {
        if (!sourcePath && fs.existsSync(wt)) throw new Error('NO_SOURCE');
        const r = await removeWorktree({ sourcePath, worktreePath: wt, branch: repo.baseBranch });
        if (!r.removed) kept.push({ repoId: repo.id, name: repo.name, path: wt, reason: r.reason });
      } catch (e) {
        kept.push({ repoId: repo.id, name: repo.name, path: wt, reason: e.message === 'NO_SOURCE' ? e.message : 'FAILED' });
      }
    }
    return kept;
  }

  // 나가거나 지운 방의 작업 폴더는 뒤에서 지운다(큰 레포는 오래 걸려 화면이 기다리지 않게). 남겨 둔 것만 알린다
  function cleanInBackground(roomId, repos) {
    cleanWorktrees(roomId, repos)
      .then((kept) => { if (kept.length) toRenderer('rooms:event', { type: 'local.worktreesKept', roomId, kept }); })
      .catch((e) => console.error('작업 폴더 정리 실패', e));
  }

  // 폴더 열기는 방 작업 폴더나 내가 연결한 원본 폴더만 허용한다
  function openableDir(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
    const target = path.resolve(p);
    const inside = (base) => { const rel = path.relative(path.resolve(base), target); return !rel.startsWith('..') && !path.isAbsolute(rel); };
    const linked = Object.values(config.rooms).flatMap((r) => Object.values(r.repos ?? {})).map((x) => path.resolve(x));
    if (!inside(batonHome()) && !linked.includes(target)) return false;
    try { return fs.statSync(target).isDirectory(); } catch { return false; }
  }

  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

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

  const handlers = {
    getConfig: () => ({ serverUrl: config.serverUrl, loggedIn: !!config.token, user: config.user ?? null, hostServer: !!config.hostServer }),
    setHostServer: ({ on }) => {
      updateConfig((c) => ({ ...c, hostServer: !!on }));
      return { hostServer: config.hostServer };
    },
    signup: (a) => authenticate(signup, a),
    login: (a) => authenticate(login, a),
    logout: () => {
      updateConfig(({ user, token, ...rest }) => ({ ...rest, token: null }));
      client?.close();
      client = null;
      roomCache.clear();
    },
    claudeStatus: () => claudeAuthStatus(),
    claudeLoginCancel: () => ({ canceled: claudeLoginCancel() }),
    claudeLogin: async () => {
      await claudeLogin();
      claudeCache.at = 0;
      for (const roomId of roomCache.keys()) sendMemberStatus(roomId);
    },
    listRooms: () => req(MSG.ROOM_LIST),
    createRoom: (a) => req(MSG.ROOM_CREATE, a),
    joinRoom: (a) => req(MSG.ROOM_JOIN, a),
    joinPublicRoom: (a) => req(MSG.ROOM_JOIN_PUBLIC, a),
    forkRoom: (a) => req(MSG.ROOM_FORK, a),
    leaveRoom: async (a) => {
      const repos = (await stateOf(a.roomId).catch(() => null))?.repos ?? [];
      await req(MSG.ROOM_LEAVE, a);
      forgetRoom(a.roomId);
      cleanInBackground(a.roomId, repos);
    },
    openRoom: async (a) => {
      const data = await req(MSG.ROOM_OPEN, a);
      sharedSync.revive(Number(a.roomId)); // 나갔다 다시 들어온 방은 동기화·감시를 다시 한다
      roomCache.set(a.roomId, data.state);
      autoLink(a.roomId, data.state);
      sendMemberStatus(a.roomId);
      rescanIfMissing();
      syncShared(a.roomId).catch((e) => console.error('공유 파일 받기 실패', e));
      const mine = config.rooms[a.roomId] ?? {};
      return { ...data, myModel: { model: mine.model ?? '', effort: mine.effort ?? '' }, myPermission: effectivePermission(config, a.roomId) };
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
    mcpCached: ({ roomId }) => ({ ...(mcpCache.get(roomId) ?? { servers: null, at: 0 }), disabled: disabledMcpOf(config, roomId) }),
    mcpRefresh: async ({ roomId }) => {
      applyDisabledMcp(roomId); // 끈 상태로 읽어야 목록의 "꺼짐" 이 맞는다
      const servers = await listMcp({ cwd: roomDirOf(roomId) });
      const entry = { servers, at: Date.now() };
      mcpCache.set(roomId, entry);
      return { ...entry, disabled: disabledMcpOf(config, roomId) };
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
      return disabledMcpOf(config, roomId);
    },
    setRoomSettings: (a) => req(MSG.ROOM_SETTINGS, a),
    getUsage: () => config.usage ?? null,
    refreshUsage: async () => {
      if (!await refreshUsage({ force: true })) throw new Error('USAGE_FAILED');
      return config.usage;
    },
    checkUpdate: () => updater.check(),
    applyUpdate: () => updater.apply(),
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
      const repos = (await stateOf(a.roomId).catch(() => null))?.repos ?? [];
      await req(MSG.ROOM_DELETE, a);
      forgetRoom(a.roomId);
      cleanInBackground(a.roomId, repos);
    },
    sendMessage: (a) => req(MSG.CHAT_SEND, a),
    retry: (a) => req(MSG.REQUEST_RETRY, a),
    cancelRequest: (a) => req(MSG.REQUEST_CANCEL, a),
    injectRequest: (a) => req(MSG.REQUEST_INJECT, a),
    sideAsk: (a) => sideChats.ask(a),
    sideStop: (a) => sideChats.stop(a),
    checkRepos,
    listReadDirs: ({ roomId }) => config.rooms[roomId]?.readDirs ?? [],
    addReadDir: ({ roomId, path: p }) => {
      if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('INVALID_INPUT');
      if (!isDir(p)) throw new Error('NOT_FOUND');
      updateConfig((c) => addReadDirs(c, roomId, [path.resolve(p)]));
      sendMemberStatus(roomId);
      return config.rooms[roomId].readDirs;
    },
    removeReadDir: ({ roomId, path: p }) => {
      updateConfig((c) => removeReadDir(c, roomId, p));
      sendMemberStatus(roomId);
      return config.rooms[roomId]?.readDirs ?? [];
    },
    listSkills: ({ roomId } = {}) => listSkills({ workDirs: roomId != null ? roomWorkDirs(roomId) : [] }),
    listRepoFiles: async ({ roomId, query }) => listRepoFiles({ roomId, repos: (await stateOf(roomId)).repos, query }),
    // 열지 않고 열 경로만 돌려준다(여는 일은 앱 쪽)
    openFolder: async ({ path: p }) => {
      if (!openableDir(p)) throw new Error('FORBIDDEN');
      return { path: path.resolve(p) };
    },
    // 공유 폴더 동기화를 기다리지 않고 공유 파일 목록만 받는다
    listSharedManifest: async ({ roomId }) => {
      if (!client) throw new Error('NOT_LOGGED_IN');
      return client.http.getManifest(roomId);
    },
    // 목록은 바로 돌려주고 동기화는 뒤에서 한다(반드시 시작한다 — 미리보기 저장이 이 호출로 올리기를 일으킨다).
    // 새로 올라간 내 파일은 서버의 shared.changed 알림으로 목록이 다시 읽힐 때 뜬다
    listShared: async ({ roomId }) => {
      if (!client) throw new Error('NOT_LOGGED_IN');
      syncShared(roomId).catch((e) => console.error('공유 파일 받기 실패', e));
      return client.http.getManifest(roomId);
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
      if (!client) throw new Error('NOT_LOGGED_IN');
      const r = await attachFiles({ roomId, files, client });
      await syncShared(roomId).catch((e) => console.error('공유 파일 받기 실패', e));
      return r;
    },
    // 미리보기용 읽기. 내 맥 사본이 있으면 그걸 읽고, 50MB 가 넘으면 읽지 않는다(2GB 파일을 통째로 메모리에 올리지 않게)
    readShared: async ({ roomId, path: p }) => {
      if (!client) throw new Error('NOT_LOGGED_IN');
      let local = null;
      try { local = safeJoin(sharedDirOf(roomId), p); } catch { throw new Error('FORBIDDEN'); }
      const size = fs.statSync(local, { throwIfNoEntry: false })?.size;
      if (size != null) {
        if (size > PREVIEW_MAX) return { tooBig: true, size };
        return { base64: fs.readFileSync(local).toString('base64') };
      }
      return { base64: (await client.http.getShared(roomId, p)).toString('base64') };
    },
    /** answers: 선택 창 답(질문 문구 → 답 글). 있으면 고른 답으로 허용 */
    answerApproval: ({ id, decision, answers }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (decision === 'allow' && answers && typeof answers === 'object') return p.resolve({ decision: 'allow', answers });
      p.resolve(decision === 'allow' ? 'allow' : 'deny');
    },
  };

  // 화면에서 온 id 는 숫자로 맞춘다(캐시·레포 비교가 숫자 기준)
  const ids = (a) => {
    const out = { ...a };
    for (const k of ['roomId', 'repoId', 'requestId']) if (out[k] != null) out[k] = Number(out[k]);
    return out;
  };
  // 자식 프로세스를 안 띄우는 것만 PATH 를 기다리지 않는다(설정·목록 읽기, 서버로 보내기, 승인 답)
  const PATH_FREE = new Set(['getConfig', 'getUsage', 'listReadDirs', 'mcpCached', 'listRooms', 'loadOlder', 'listSharedManifest', 'answerApproval']);
  const wrapped = Object.fromEntries(Object.entries(handlers).map(([name, fn]) => {
    const run = (a = {}) => fn(ids(a));
    return [name, PATH_FREE.has(name) ? run : afterPath(run)];
  }));

  // 캡처 모드는 설정을 읽기 전에 임시 BATON_HOME 을 잡아 둬야 한다(호출 쪽 몫)
  async function start({ capture = false } = {}) {
    config = loadConfig();
    // 캡처 중에는 실제 소스 폴더를 건드리지 않게 git 이 아닌 임시 폴더를 가리킨다
    updater = createUpdater({
      root: capture ? process.env.BATON_HOME : path.resolve(here, '..', '..'),
      isBusy: () => runs.size > 0,
      relaunch: () => relaunch(),
      notify: (s) => toRenderer('update', s),
      appCommit: process.env.BATON_APP_COMMIT || null, // 맥 앱이 넘겨 준 빌드 커밋
    });
    const background = !capture && !process.env.BATON_NO_BACKGROUND; // 테스트 등에서 BATON_NO_BACKGROUND=1 이면 바깥을 건드리는 작업을 돌리지 않는다
    connectClient(); // 서버 연결은 PATH 를 기다리지 않는다
    if (background) afterPath(() => {
      updater.start();
      refreshUsage();
      setInterval(refreshUsage, 5 * 60 * 1000).unref();
      // Claude Code 를 최신으로: 시작 10초 뒤, 그 뒤 6시간마다(새 모델은 새 버전을 요구한다)
      setTimeout(() => updateClaude('auto'), 10000).unref();
      setInterval(() => updateClaude('auto'), 6 * 60 * 60 * 1000).unref();
      rescan().catch((e) => console.error('레포 찾기 실패', e)); // 저장된 목록을 먼저 쓰고 백그라운드에서 다시 찾는다
    })();
  }

  const stop = () => { for (const ac of runs.values()) ac.abort(); sharedSync.close(); };

  // 창이 다시 앞으로 왔을 때(터미널에서 clone 하고 돌아왔을 때 등)
  const onFocus = afterPath(() => { rescanIfMissing(); refreshUsage(); });

  return { handlers: wrapped, start, stop, onFocus, getClient: () => client };
}

// 자체 점검: 창 없이 서버·클라이언트·승인 MCP 가 도는지 확인한다(claude 실행은 안 한다)
export async function smoke() {
  const out = {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-smoke-'));
  let server;
  let smokeClient;
  let bridge;
  const step = async (name, fn) => {
    try { out[name] = { ok: true, ...(await fn()) }; } catch (e) { out[name] = { ok: false, error: e.message }; }
  };
  try {
    await step('server', async () => {
      const { startServer } = await import('../../server/src/index.js');
      server = await startServer({ port: 0, dataDir: path.join(tmp, 'data') });
      return { port: server.port };
    });
    const url = `http://localhost:${server?.port}`;
    let session;
    await step('signup', async () => {
      session = await signup(url, { email: 'smoke@x.com', password: 'password1', name: 'smoke' });
      return {};
    });
    await step('connect', async () => {
      smokeClient = createServerClient({ serverUrl: url, token: session.token });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('TIMEOUT')), 5000);
        smokeClient.on('status', (s) => { if (s.connected) { clearTimeout(t); resolve(); } });
        if (smokeClient.connected) { clearTimeout(t); resolve(); }
      });
      return {};
    });
    await step('roomCreate', async () => ({ roomId: (await smokeClient.request(MSG.ROOM_CREATE, { name: '점검' })).id }));
    await step('claudeAuth', async () => {
      const s = await claudeAuthStatus();
      return { loggedIn: s.loggedIn, subscriptionType: s.subscriptionType ?? null, error: s.error };
    });
    await step('approveMcp', async () => {
      const { startApprovalBridge } = await import('./runner/approve.js');
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
      bridge = await startApprovalBridge({ askUser: async () => 'allow' });
      const { command, args, env } = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, 'utf8')).mcpServers.rooms;
      const mcp = new Client({ name: 'smoke', version: '0' });
      await mcp.connect(new StdioClientTransport({ command, args, env: { ...process.env, ...env } }));
      try {
        const tools = (await mcp.listTools()).tools.map((t) => t.name);
        const call = JSON.parse((await mcp.callTool({ name: 'approve', arguments: { tool_name: 'Bash', input: { a: 1 } } })).content[0].text);
        return { hasApprove: tools.includes('approve'), hasGitRead: tools.includes('git_read'), allowWorks: call.behavior === 'allow' };
      } finally { await mcp.close(); }
    });
  } finally {
    smokeClient?.close();
    await bridge?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // claude 로그인 안 돼 있어도 점검 자체는 성공으로 본다(로그인 여부는 값으로 보고)
  const required = ['server', 'signup', 'connect', 'roomCreate', 'approveMcp'];
  const ok = required.every((k) => out[k]?.ok) && out.approveMcp?.hasApprove && out.approveMcp?.hasGitRead && out.approveMcp?.allowWorks;
  out.ok = !!ok;
  return out;
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MSG } from '@baton/shared/protocol.js';
import { loadConfig, saveConfig, effectiveModel, disabledMcpOf } from './localConfig.js';
import { fetchUsage } from './usage.js';
import { createUpdater } from './updater.js';
import { createServerClient, getServerCommit } from './serverClient.js';
import { claudeUpdate } from './claudeAuth.js';
import { roomDirOf } from './runner/sync.js';
import { writeDisabledMcp } from './mcpConfig.js';
import { createSideChats } from './sideChat.js';
import { addConnectWait } from './stdio.js';
import { createSharedFiles } from './sharedFiles.js';
import { createRepos } from './repos.js';
import { createRuns } from './runs.js';
import { createHandlers } from './handlers.js';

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

  const toRenderer = (channel, payload) => emit(channel, payload);

  // 설정 바꾸기는 여기 한 곳에서: 내용이 같으면 쓰지 않고, 저장에 실패하면 되돌리고 던진다(바꾼 척하지 않게). 저장했으면 true
  function updateConfig(fn) {
    const prev = ctx.config;
    const next = fn(prev);
    if (JSON.stringify(next) === JSON.stringify(prev)) return false;
    ctx.config = next;
    try { saveConfig(next); } catch (e) { ctx.config = prev; throw e; }
    return true;
  }

  async function req(type, payload) {
    const c = ctx.client;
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
  const stateOf = async (roomId) => ctx.roomCache.get(roomId) ?? await fetchState(roomId);

  // 방 작업 폴더의 Claude Code 설정에 이 방에서 끈 커넥터를 쓴다
  const applyDisabledMcp = (roomId, cfg = ctx.config) => {
    const dir = roomDirOf(roomId);
    let key = dir;
    try { key = fs.realpathSync(dir); } catch { /* 아직 폴더가 없으면 그대로 */ }
    return writeDisabledMcp({ dir: key, names: disabledMcpOf(cfg, roomId) });
  };

  /**
   * 모듈(runs·repos·sharedFiles·handlers)이 함께 쓰는 상태와 도우미.
   * config·client·updater·claudeCache 는 통째로 바뀌므로 꺼내 두지 말고 쓸 때마다 ctx 에서 읽는다
   */
  const ctx = {
    config: undefined,
    client: null,
    updater: null,
    claudeCache: { at: 0, ok: false },
    roomCache: new Map(), // roomId → 방 상태
    runs: new Map(), // requestId → AbortController
    runningRooms: new Map(), // roomId → 이 PC 에서 실행 중인 요청 수
    transcriptMarks: new Map(), // roomId → 이 맥이 마지막으로 성공시킨 실행의 대화 원본 지문(같으면 다음 실행이 원본을 받지 않는다)
    mcpCache: new Map(), // roomId → {servers, at}
    toRenderer, updateConfig, req, fetchState, stateOf, applyDisabledMcp,
  };

  // 방 공유 파일을 내 PC 폴더(~/.baton/<방>/shared)에 받아 둔다
  const shared = createSharedFiles(ctx);
  const repos = createRepos(ctx);
  // 사이드 채팅: 방 세션을 갈라 이 맥에서만 읽기 전용으로 묻는다(서버로 보내지 않음)
  const sideChats = createSideChats({
    emit: toRenderer,
    getHttp: () => { if (!ctx.client) throw new Error('NOT_CONNECTED'); return ctx.client.http; },
    roomDirOf,
    isRunning: (roomId) => ctx.runningRooms.has(roomId),
    stateOf,
    modelOf: (roomId, state) => effectiveModel(ctx.config, roomId, state?.room),
  });

  // Claude Code 업데이트(동시에 한 번만). 바뀌었거나, 오래돼 실패한 경우엔 결과를 화면에 알린다
  let claudeUpdating = null;
  function updateClaude(reason) {
    claudeUpdating ??= claudeUpdate().then((r) => {
      ctx.claudeCache = { at: 0, ok: false }; // 로그인 상태도 다시 읽게
      if (r.updated || reason === 'outdated') emit('claude:update', { ...r, reason });
      return r;
    }).finally(() => { claudeUpdating = null; });
    return claudeUpdating;
  }

  const runs = createRuns(ctx, { repos, shared, updateClaude });

  // 사용량: 실행 때 오는 값 외에도 `claude -p /usage`(모델 호출 없음)로 5분마다·창으로 돌아올 때(1분에 한 번까지) 읽는다
  let usageAt = 0;
  // force: 화면의 새로고침 버튼(1분 제한 없이 바로). 못 읽으면 false
  async function refreshUsage({ force = false } = {}) {
    if (process.env.BATON_SCREENSHOT || process.env.BATON_NO_BACKGROUND) return false;
    if (!force && Date.now() - usageAt < 60000) return false;
    usageAt = Date.now();
    const found = await fetchUsage().catch(() => undefined);
    if (!found) return false;
    updateConfig((c) => ({ ...c, usage: { ...c.usage, ...found, updatedAt: Date.now() } }));
    toRenderer('usage', ctx.config.usage);
    return true;
  }

  // 나가거나 지운 방: 캐시·감시·사이드 채팅을 버린다(나간 방에 상태 알림·홈 훑기가 계속 가지 않게)
  function forgetRoom(roomId) {
    ctx.roomCache.delete(roomId);
    ctx.mcpCache.delete(roomId);
    ctx.transcriptMarks.delete(roomId);
    sideChats.forget(roomId);
    shared.sharedSync.forget(roomId);
  }

  // 서버 알림 타입 → 처리. 처리 뒤 알림을 화면(rooms:event)에 그대로 넘긴다.
  // 처리 함수가 true 를 돌려주면 넘기지 않는다(실행 지시는 화면 몫이 아니고, 공유 변경은 받은 뒤에 직접 넘긴다)
  const onServer = {
    __proto__: null,
    [MSG.ROOM_STATE]: (m) => { repos.onRoomState(m.state); },
    [MSG.ROOM_DELETE]: (m) => { forgetRoom(m.roomId); },
    // 다른 사람이 공유 파일을 바꿨으면 이 PC 에 받아 둔 방만 다시 맞춘다
    [MSG.SHARED_CHANGED]: (m) => {
      if (!fs.existsSync(roomDirOf(m.roomId))) return;
      // 받은 뒤에 화면에 알린다(먼저 알리면 미리보기·시각화 카드가 옛 로컬 사본을 읽는다)
      shared.syncShared(m.roomId).catch((e) => console.error('공유 파일 받기 실패', e)).finally(() => toRenderer('rooms:event', m));
      return true;
    },
    [MSG.CODE_CHANGED]: (m) => { repos.onCodeChanged(m); },
    [MSG.RUN_START]: (m) => { runs.handleRunStart(m.runStart); return true; },
    [MSG.RUN_CANCEL]: (m) => { ctx.runs.get(Number(m.requestId))?.abort(); return true; },
    [MSG.RUN_INJECT]: (m) => { runs.handleInject(m); return true; },
    [MSG.RUN_CONTROL]: (m) => { runs.handleControl(m); return true; },
  };

  function connectClient() {
    ctx.client?.close();
    ctx.client = null;
    ctx.transcriptMarks.clear(); // 다른 서버·계정이면 방 id·버전이 겹칠 수 있다
    const { config } = ctx;
    if (!config.serverUrl || !config.token) return;
    const c = createServerClient({ serverUrl: config.serverUrl, token: config.token });
    ctx.client = c;
    c.on('status', (s) => {
      toRenderer('conn:status', s);
      if (s.connected) getServerCommit(ctx.config.serverUrl).then((commit) => ctx.updater?.setServerCommit(commit)).catch(() => {});
    });
    c.on('*', afterPath((m) => {
      if (onServer[m.type]?.(m) === true) return;
      toRenderer('rooms:event', m);
    }));
  }

  const handlers = createHandlers(ctx, { runs, repos, shared, sideChats, connectClient, refreshUsage, forgetRoom });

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
    ctx.config = loadConfig();
    // 캡처 중에는 실제 소스 폴더를 건드리지 않게 git 이 아닌 임시 폴더를 가리킨다
    ctx.updater = createUpdater({
      root: capture ? process.env.BATON_HOME : path.resolve(here, '..', '..'),
      isBusy: () => ctx.runs.size > 0,
      relaunch: () => relaunch(),
      notify: (s) => toRenderer('update', s),
      appCommit: process.env.BATON_APP_COMMIT || null, // 맥 앱이 넘겨 준 빌드 커밋
    });
    const background = !capture && !process.env.BATON_NO_BACKGROUND; // 테스트 등에서 BATON_NO_BACKGROUND=1 이면 바깥을 건드리는 작업을 돌리지 않는다
    connectClient(); // 서버 연결은 PATH 를 기다리지 않는다
    if (background) afterPath(() => {
      ctx.updater.start();
      refreshUsage();
      setInterval(refreshUsage, 5 * 60 * 1000).unref();
      // Claude Code 를 최신으로: 시작 10초 뒤, 그 뒤 6시간마다(새 모델은 새 버전을 요구한다)
      setTimeout(() => updateClaude('auto'), 10000).unref();
      setInterval(() => updateClaude('auto'), 6 * 60 * 60 * 1000).unref();
      repos.rescan().catch((e) => console.error('레포 찾기 실패', e)); // 저장된 목록을 먼저 쓰고 백그라운드에서 다시 찾는다
    })();
  }

  const stop = () => { for (const ac of ctx.runs.values()) ac.abort(); shared.sharedSync.close(); };

  // 창이 다시 앞으로 왔을 때(터미널에서 clone 하고 돌아왔을 때 등)
  const onFocus = afterPath(() => { repos.rescanIfMissing(); refreshUsage(); });

  return { handlers: wrapped, start, stop, onFocus, getClient: () => ctx.client };
}

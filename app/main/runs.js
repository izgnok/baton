import { randomUUID } from 'node:crypto';
import { MSG } from '@baton/shared/protocol.js';
import { effectiveModel, effectivePermission, disabledMcpOf } from './localConfig.js';
import { mergeUsage } from './usage.js';
import { runTurn } from './runner/turn.js';
import { worktreePath } from './runner/worktree.js';
import { createRoomTools } from './roomTools.js';

/**
 * 이 맥에서 도는 실행: 서버가 배정한 실행 시작, 실행 중 끼워 넣기·제어, 권한 승인 질문, 방 도구 배선
 * @param {object} ctx createService 가 만든 공유 상태(service.js 참고)
 * @param {{repos: ReturnType<typeof import('./repos.js').createRepos>, shared: ReturnType<typeof import('./sharedFiles.js').createSharedFiles>,
 *   updateClaude: (reason: string) => unknown}} deps
 */
export function createRuns(ctx, { repos, shared, updateClaude }) {
  const { runs, runningRooms, roomCache, transcriptMarks, toRenderer, updateConfig, fetchState, applyDisabledMcp } = ctx;
  const pending = new Map(); // 승인 id → {resolve, requestId}
  const injectors = new Map(); // requestId → 실행 중인 claude 에 글을 넣는 함수(실행이 끝나면 지운다)
  const controllers = new Map(); // requestId → 실행 중인 claude 에 제어 요청을 보내는 함수
  const roomActive = new Map(); // roomId → 이 PC 에서 진행 중인 실행들 {ac, done}. 같은 방 폴더에서 두 실행이 겹치지 않게 하는 데 쓴다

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

  /** answers: 선택 창 답(질문 문구 → 답 글). 있으면 고른 답으로 허용 */
  function answerApproval({ id, decision, answers }) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (decision === 'allow' && answers && typeof answers === 'object') return p.resolve({ decision: 'allow', answers });
    p.resolve(decision === 'allow' ? 'allow' : 'deny');
  }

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
          return void ctx.client?.request(MSG.RUN_FAIL, { requestId, reason: e.message }).catch(() => {});
        }
      }
      const { config, client } = ctx;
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
          await repos.waitCopies(roomId);
          await shared.sharedSync.pushLocal(roomId);
        },
        sharedBase: () => shared.sharedSync.baseOf(roomId),
        onSharedSynced: (snap) => shared.sharedSync.markSynced(roomId, snap),
        transcriptMarks,
        lastApplied: config.rooms[roomId]?.code ?? {},
        onCodeApplied: (repoId, snapshot) => repos.setApplied(roomId, repoId, snapshot), // 사본이 맞춰진 서버 스냅샷은 이 맥에만 기록한다
        ensureSource: (repo) => repos.cloneSource(roomId, repo),
        onTool: roomToolsFor(roomId, requestId),
        readDirs: config.rooms[roomId]?.readDirs ?? [],
        repoIndex: config.repoIndex?.repos ?? [],
        ...effectiveModel(config, roomId, state.room), // 개인 선택 → 방 설정 → 내 Claude 설정
        permissionMode: effectivePermission(config, roomId), // 내 선택(이 맥·이 방), 기본 auto
        // 다른 프로세스가 ~/.claude.json 을 덮어썼어도 실행 직전에 끈 커넥터를 다시 맞춘다. 끈 게 없으면 실패해도 그냥 간다
        beforeClaude: () => {
          try { applyDisabledMcp(roomId); } catch (e) { if (disabledMcpOf(ctx.config, roomId).length) throw new Error('MCP_CONFIG_FAILED'); }
        },
        onClaudeOutdated: () => { updateClaude('outdated'); },
        onInjectReady: (fn) => injectors.set(requestId, fn),
        onControlReady: (fn) => controllers.set(requestId, fn),
        onRateLimit: (ev) => {
          const usage = mergeUsage(ctx.config.usage, ev, Date.now());
          if (!usage) return;
          // 사용률이 그대로면(확인 시각만 바뀜) 설정 파일을 다시 쓰지 않는다. 화면의 확인 시각은 갱신한다
          if (JSON.stringify({ ...usage, updatedAt: 0 }) === JSON.stringify({ ...ctx.config.usage, updatedAt: 0 })) ctx.config = { ...ctx.config, usage };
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
        shared.syncShared(roomId).catch(() => {}); // 실행이 올린 결과로 기준(스냅샷)을 다시 맞춘다
        repos.flushAfterRun(roomId); // 실행 중에 온 다른 멤버의 변경·레포 변경
      }
    }
  }

  // 서버가 대기 요청을 실행 중인 Claude 에 넣으라고 했다. 실행이 없거나 이미 닫혔으면 ok:false
  function handleInject({ requestId, injectId, text }) {
    let ok = false;
    try { ok = injectors.get(Number(requestId))?.(String(text), `inject-${Number(injectId)}`) === true; } catch { /* 못 넣었다고 알린다 */ }
    ctx.client?.request(MSG.RUN_INJECTED, { requestId, injectId, ok }).catch(() => {});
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
    ctx.client?.request(MSG.RUN_CONTROL_RESULT, reply).catch(() => {});
  }

  // ---- 방 도구(Claude 가 방 설정을 바꾸는 MCP 도구) ----
  function roomToolsFor(roomId, requestId) {
    const { client } = ctx;
    const tools = createRoomTools({
      roomId,
      requestId,
      client,
      getState: () => roomCache.get(roomId),
      repoIndex: ctx.config.repoIndex?.repos ?? [],
      getSource: (repoId) => ctx.config.rooms[roomId]?.repos?.[repoId],
      setSource: (repoId, localPath) => { repos.linkLocal(roomId, repoId, localPath); repos.sendMemberStatus(roomId); toRenderer('rooms:event', { type: 'local.repos', roomId }); },
      worktreeOf: (repo) => worktreePath(roomId, repo),
      syncRepo: (repoId) => repos.syncCopy(roomId, repoId, { fresh: true }),
      removeCopy: (repoId) => repos.removeCopy(roomId, repoId),
    });
    // 레포를 정하거나 뺀 도구는 성공하면 그 문구를 채팅에 한 줄 남긴다
    return async (name, input) => {
      const text = await tools(name, input);
      if (name === 'room_set_repo' || name === 'room_remove_repo') {
        ctx.client?.request(MSG.RUN_EVENT, { requestId, event: { type: 'rooms_repo_set', text } }).catch(() => {});
      }
      return text;
    };
  }

  return { handleRunStart, handleInject, handleControl, answerApproval };
}

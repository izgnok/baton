import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MSG } from '@baton/shared/protocol.js';
import { preflight } from './preflight.js';
import { pullRoom, collectChanges, scanShared, fileMark, transcriptFile, roomDirOf } from './sync.js';
import { buildPrompt, buildSystemPrompt, readDirImports } from './prompt.js';
import { runClaude } from './claude.js';
import { startApprovalBridge, ROOM_READ_TOOLS } from './approve.js';
import { pendingChanges, worktreePath, fetchBranch } from './worktree.js';
import { remoteHas } from './codeState.js';
import { syncRepoCode, uploadRepoCode, updateRoomRef } from './codeSync.js';

const memoryIndexOf = (roomDir) => {
  const f = path.join(roomDir, 'shared', 'memory', 'INDEX.md');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '(아직 없음)';
};

// 읽기 허용 규칙. Claude Code 권한 규칙에서 절대 경로는 // 로 시작한다
const readRules = (dirs) => dirs.flatMap((d) => ['Read', 'Glob', 'Grep'].map((t) => `${t}(/${d}/**)`));

const BACKGROUND_SYSTEM = new Set(['task_started', 'task_updated', 'task_notification', 'background_tasks_changed']);

const isGitDir = (d) => fs.existsSync(path.join(d, '.git'));

const TOOL_RESULT_MAX = 200;
const cut = (t) => {
  const x = t.slice(0, TOOL_RESULT_MAX);
  return /[\ud800-\udbff]$/.test(x) ? x.slice(0, -1) : x; // 글자 쌍이 반으로 잘리지 않게
};

/**
 * 서버로 올리는 이벤트를 줄인다: user 이벤트의 tool_result 본문은 앞 200자만(배열이면 text 블록을 합쳐서), 최상위 tool_use_result 는 뺀다.
 * 화면이 읽는 것은 앞부분(예: "Async agent launched")과 tool_use_id 뿐이다. assistant 이벤트와 원본 객체는 그대로 둔다
 */
export function slimEvent(ev) {
  if (ev?.type !== 'user') return ev;
  const { tool_use_result: _drop, ...rest } = ev;
  if (Array.isArray(rest.message?.content)) {
    const content = rest.message.content.map((b) => {
      if (b?.type !== 'tool_result') return b;
      const c = Array.isArray(b.content)
        ? b.content.filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('')
        : b.content;
      return { ...b, content: typeof c === 'string' ? cut(c) : c };
    });
    rest.message = { ...rest.message, content };
  }
  return rest;
}

/**
 * @claude 한 번 처리. 던지지 않고 결과를 돌려준다
 * @param {{runStart: object, roomState: {repos: object[]}, roomRepoPaths: Record<string, string>,
 *   client: {request: (type: string, payload: object) => Promise<any>},
 *   http: Parameters<typeof pullRoom>[0]['http'],
 *   askUser: (q: object) => Promise<'allow'|'deny'>, closeApproval?: (requestId: number) => void,
 *   lastApplied?: Record<string, string>, onCodeApplied?: (repoId: number, snapshot: string|null) => void,
 *   beforeSync?: () => Promise<unknown>, ensureSource?: (repo: object) => Promise<string>, onTool?: (name: string, input: object) => Promise<string>,
 *   readDirs?: string[], repoIndex?: {path: string, name: string, remoteUrl: string}[],
 *   model?: string, effort?: string, permissionMode?: string, beforeClaude?: () => unknown, onRateLimit?: (ev: object) => void, onClaudeOutdated?: () => void,
 *   onInjectReady?: (inject: (text: string) => boolean) => void,
 *   onControlReady?: (control: (subtype: string, payload?: object) => Promise<object>) => void,
 *   sharedBase?: () => Map<string, string>|null, onSharedSynced?: (snapshot: Map<string, string>) => Promise<unknown>,
 *   transcriptMarks?: Map<number, {version: number, sessionId: string, size: number, mtimeMs: number}>,
 *   claudeBin?: string, heartbeatMs?: number, signal?: AbortSignal}} opts
 * transcriptMarks: 방 → 이 맥이 마지막으로 성공시킨 실행의 대화 원본 지문. 이번 실행이 그 버전·세션에서 시작하고 로컬 파일 지문이 같으면 원본을 받지 않는다.
 *   실행을 시작할 때 지우고 RUN_FINISH 성공 뒤에만 다시 쓴다(실패·취소·거절 뒤에는 claude 가 덧붙인 잔여가 있을 수 있어 반드시 받는다)
 * onSharedSynced: RUN_FINISH 성공 뒤 공유 폴더 기준(시작 때 받은 서버 내용 + 이번에 올린 결과)을 넘긴다
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function runTurn({
  runStart, roomState, roomRepoPaths, client, http, askUser, closeApproval, beforeSync,
  lastApplied = {}, onCodeApplied, ensureSource, onTool, readDirs = [], repoIndex = [], model, effort, permissionMode = 'auto', beforeClaude, onRateLimit, onClaudeOutdated, onInjectReady, onControlReady, claudeBin, heartbeatMs = 10000, signal, sharedBase, onSharedSynced, transcriptMarks,
}) {
  const { requestId, roomId } = runStart;
  const send = (type, payload) => Promise.resolve().then(() => client.request(type, payload));
  let bridge = null;
  let timer = null;
  // 서버가 heartbeat 에 running:false 로 답하면(30초 넘게 끊겨 서버가 이미 실패 처리·다음 실행 배정) 이 실행은 중단한다
  const abort = new AbortController();
  let superseded = false;
  const alive = () => { if (superseded) throw new Error('SUPERSEDED'); };
  if (signal?.aborted) abort.abort(); else signal?.addEventListener('abort', () => abort.abort(), { once: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-code-'));
  const mark = transcriptMarks?.get(roomId);
  transcriptMarks?.delete(roomId);
  const keepTranscript = (file) => {
    const now = fileMark(file);
    return !!mark && !!now && mark.version === runStart.transcriptVersion && mark.sessionId === runStart.sessionId
      && now.size === mark.size && now.mtimeMs === mark.mtimeMs;
  };

  // 준비: 원본 점검(없으면 받기), 레포 사본 맞추기·공유 파일·대화 원본 받기, 프롬프트 만들기
  async function prepare() {
    await beforeSync?.();
    alive();

    // 시작 때 값을 고정한다(실행 중 방장이 바꿔도 이번 실행은 그대로)
    const repos = roomState.repos.map((r) => ({ ...r }));
    const paths = { ...roomRepoPaths };

    let pre = await preflight(repos, paths);
    // 내 PC 에 원본이 없는 레포는 실패 대신 받아 온다
    if (ensureSource && pre.results.some((r) => r.block === 'MISSING')) {
      for (const r of pre.results.filter((x) => x.block === 'MISSING')) {
        try { paths[r.repoId] = await ensureSource(repos.find((x) => x.id === r.repoId)); } catch { throw new Error('CLONE_FAILED'); }
      }
      pre = await preflight(repos, paths);
    }
    if (!pre.ok) throw new Error(`PREFLIGHT:${pre.results.find((r) => r.block).block}`);

    // 레포마다 방 전용 사본을 서버 코드 상태로 맞추고(레포끼리 동시에), 같이 공유 파일·대화 원본을 받는다. 충돌이면 실행하지 않는다.
    // 하나가 실패해도 전부 끝난 뒤에 던진다(던진 뒤에 공유 폴더·원본을 쓰는 작업이 남지 않게)
    const trees = repos.map((r) => ({ repo: r, source: paths[r.id], wt: worktreePath(roomId, r) }));
    const synced = {}; // repoId → 맞춘 서버 스냅샷
    const stale = []; // 원격에서 최신을 받지 못한 레포
    const roomDir = roomDirOf(roomId);
    const settled = await Promise.allSettled([
      ...trees.map(async (t) => {
        const r = await syncRepoCode({
          http, roomId, repo: t.repo, sourcePath: t.source, worktree: t.wt, lastApplied: lastApplied[t.repo.id] ?? null, tmpDir,
        });
        if (r.status === 'conflict') throw new Error('CODE_CONFLICT');
        synced[t.repo.id] = r.snapshot;
        if (r.stale) stale.push(t.repo.id);
      }),
      pullRoom({ http, roomId, roomDir, sessionId: runStart.sessionId, base: sharedBase?.() ?? null, keepTranscript }),
    ]);
    const failed = settled.find((x) => x.status === 'rejected');
    if (failed) throw failed.reason;
    const { snapshot } = settled.at(-1).value;
    alive();
    if (stale.length) {
      const repos = trees.filter((t) => stale.includes(t.repo.id)).map((t) => ({ name: t.repo.name, branch: t.repo.baseBranch }));
      await send(MSG.RUN_EVENT, { requestId, event: { type: 'rooms_fetch_stale', repos } }).catch(() => {});
    }
    const prompt = buildPrompt(runStart);

    // 함께 읽는 폴더·내 PC 레포는 읽기만 허용한다(없어진 폴더는 뺀다)
    const readable = [...new Set(readDirs)].filter((d) => fs.existsSync(d));
    const systemPrompt = buildSystemPrompt({
      requesterName: runStart.requesterName,
      memoryIndex: memoryIndexOf(roomDir),
      repos: trees.map((t) => ({ name: t.repo.name, baseBranch: t.repo.baseBranch, workBranch: t.repo.workBranch, dir: path.relative(roomDir, t.wt), stale: stale.includes(t.repo.id) })),
      readDirs: readable,
      readImports: readable.map((dir) => ({ dir, files: readDirImports(dir) })),
      indexRepos: repoIndex.map((r) => ({ name: r.name, path: r.path })),
    });
    const readPaths = [...new Set([...repoIndex.map((r) => r.path), ...readable])];
    const readRepos = [...new Set([...readPaths, ...trees.map((t) => t.wt), ...trees.map((t) => t.source)])].filter(isGitDir);
    return { trees, synced, roomDir, snapshot, prompt, systemPrompt, readable, readPaths, readRepos };
  }

  // 실행: 승인 다리를 띄우고 claude 를 돌린다. 다리는 finally 가 닫는다
  async function execute({ trees, roomDir, prompt, systemPrompt, readable, readPaths, readRepos }) {
    bridge = await startApprovalBridge({
      readRepos,
      onTool,
      askUser: async (q) => {
        await send(MSG.RUN_APPROVAL, { requestId, state: 'pending', toolName: q.toolName }).catch(() => {});
        const answer = await askUser(q);
        await send(MSG.RUN_APPROVAL, { requestId, state: 'resolved', toolName: q.toolName }).catch(() => {});
        return answer;
      },
    });

    await beforeClaude?.(); // 실행 직전 마지막 준비(방별 커넥터 끄기 적용). 던지면 실행도 실패한다
    alive();
    const result = await runClaude({
      cwd: roomDir,
      prompt,
      sessionId: runStart.sessionId ?? undefined,
      fork: runStart.fork === true,
      addDirs: [...trees.map((t) => t.wt), ...readable],
      env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' },
      allowedTools: ['mcp__rooms__git_read', ...ROOM_READ_TOOLS, ...readRules(readPaths)],
      systemPrompt,
      mcpConfigPath: bridge.mcpConfigPath,
      permissionMode,
      model,
      effort,
      claudeBin,
      signal: abort.signal,
      onInject: onInjectReady, // 실행 중 끼워 넣기 함수(stdin 이 닫히면 false)
      onControl: onControlReady, // 백그라운드 작업 멈추기·출력 읽기(stop_task·get_task_output)
      onEvent: (ev) => {
        // hook·init 은 화면에 필요 없다. 백그라운드 작업(셸·서브에이전트)의 시작·변화·끝남 알림만 통과
        if (ev.type === 'system' && !BACKGROUND_SYSTEM.has(ev.subtype)) return;
        // 내 사용량은 서버로 보내지 않고 이 PC 에만 둔다
        if (ev.type === 'rate_limit_event') { try { onRateLimit?.(ev); } catch { /* 저장 실패는 실행을 막지 않는다 */ } return; }
        // 이 맥의 Claude Code 가 오래돼 모델을 못 쓰면 업데이트를 맡긴다(사용자는 [다시 보내기])
        if (ev.type === 'result' && ev.is_error && /or newer is required/i.test(String(ev.result ?? ''))) {
          try { onClaudeOutdated?.(); } catch { /* 업데이트 실패는 실행 결과와 무관 */ }
        }
        send(MSG.RUN_EVENT, { requestId, event: slimEvent(ev) }).catch(() => {});
      },
    });
    alive();
    return result;
  }

  // 마무리(성공했을 때만): 레포 변경 올리기·승격, 대화 원본·큰 결과 파일 올리기, RUN_FINISH, 이 맥 기준 기록
  async function finish({ trees, synced, roomDir, snapshot }, result) {
    // 레포마다 바뀐 것만 올리고, 작업 브랜치가 원격에 생겼으면(push) 기준으로 승격한다
    const codeStates = [];
    const promotedRepoIds = [];
    const tooBig = [];
    const applied = {}; // repoId → 이 맥 사본이 맞춰진 서버 스냅샷
    const results = [];
    for (const t of trees) {
      const { repo } = t;
      let promote = false;
      if (repo.workBranch) {
        // 원격에 닿지 못하면 승격하지 않고 지나간다(다음 실행에서 다시 본다)
        promote = await remoteHas({ worktree: t.wt, branch: repo.workBranch }).catch(() => false);
        if (promote) await fetchBranch(t.source, repo.workBranch);
      }
      const base = promote ? repo.workBranch : repo.baseBranch;
      const up = await uploadRepoCode({
        http, roomId, requestId, repo: { ...repo, baseBranch: base }, worktree: t.wt, prev: promote ? null : synced[repo.id],
        parts: repo.code?.parts ?? 0, tmpDir,
      });
      if (promote) promotedRepoIds.push(repo.id);
      applied[repo.id] = promote ? null : synced[repo.id];
      if (up.entry) {
        codeStates.push(up.entry);
        applied[repo.id] = up.entry.snapshot;
        await updateRoomRef({ sourcePath: t.source, roomId, repoId: repo.id, snapshot: up.entry.snapshot });
      } else if (up.tooBig) tooBig.push(repo.name);
      // 방 작업 폴더의 변경을 채팅에 보여 준다(커밋·push 는 사람이 시킨 뒤 Claude 가 한다)
      try {
        const c = await pendingChanges({ worktreePath: t.wt, branch: base });
        if (c.files.length || c.ahead > 0) results.push({ repoId: repo.id, name: repo.name, branch: base, ...c });
      } catch { /* 이 레포는 건너뛴다 */ }
    }
    if (results.length) await send(MSG.RUN_EVENT, { requestId, event: { type: 'rooms_code_changes', results } }).catch(() => {});
    if (tooBig.length) await send(MSG.RUN_EVENT, { requestId, event: { type: 'rooms_code_too_big', repos: tooBig } }).catch(() => {});

    // 대화 원본은 RUN_FINISH 에 싣지 않고(커질수록 웹소켓 한 메시지에 담기지 않는다) 먼저 흘려 올린다
    const transcriptFileOf = transcriptFile({ cwd: roomDir, sessionId: result.sessionId });
    const sentMark = fileMark(transcriptFileOf); // 올리기 전 지문(올리는 동안 바뀌면 다음 실행이 받는다)
    const { uploadId: transcriptUploadId } = await http.uploadTranscript(roomId, requestId, transcriptFileOf);
    // 큰 결과 파일도 먼저 흘려 올린다. 실패하면 실행도 실패
    const files = scanShared(path.join(roomDir, 'shared'));
    const collected = collectChanges({ roomDir, snapshot, files });
    for (const c of collected.filter((x) => x.big)) await http.uploadShared(roomId, c.path, c.file, null, { force: true });
    const sharedChanges = collected.filter((x) => !x.big);
    const fin = await send(MSG.RUN_FINISH, {
      requestId, transcriptVersion: runStart.transcriptVersion, sessionId: result.sessionId, transcriptUploadId, sharedChanges,
      codeStates, promotedRepoIds,
    });
    // 서버가 받은 뒤에만 이 맥이 맞춘 상태를 기록한다. 서버가 건너뛴 레포(기준 브랜치·이전 스냅샷 불일치)는 맞춘 게 아니다
    const skipped = new Set((fin?.skippedRepoIds ?? []).map(Number));
    for (const [repoId, snap] of Object.entries(applied)) {
      if (skipped.has(Number(repoId))) continue;
      try { onCodeApplied?.(Number(repoId), snap); } catch { /* 저장 실패는 이미 끝난 실행을 실패로 만들지 않는다 */ }
    }
    if (sentMark && fin?.newVersion != null) transcriptMarks?.set(roomId, { version: fin.newVersion, sessionId: result.sessionId, ...sentMark });
    // 공유 폴더 기준 = 시작 때 받은 서버 내용 + 이번에 올린 것(지운 것은 뺀다). 실행 중 다른 멤버가 바꾼 파일은 넣지 않는다(끝난 뒤 받기가 가져온다)
    const sha = new Map(files.map((f) => [f.path, f.sha256]));
    const base = new Map(snapshot);
    for (const c of collected) if (c.contentBase64 === null) base.delete(c.path); else base.set(c.path, sha.get(c.path));
    await Promise.resolve().then(() => onSharedSynced?.(base)).catch(() => {}); // 기록 실패는 다음 sync 가 다시 올릴 뿐
  }

  try {
    // 서버는 차례를 넘긴 순간부터 30초를 잰다. 점검·받기가 길어도 끊기지 않게 맨 먼저 시작
    const beat = () => send(MSG.RUN_HEARTBEAT, { requestId })
      .then((r) => { if (r?.running === false) { superseded = true; abort.abort(); } })
      .catch(() => {});
    beat();
    timer = setInterval(beat, heartbeatMs);
    const prepared = await prepare();
    const result = await execute(prepared);
    await finish(prepared, result);
    return { ok: true };
  } catch (e) {
    if (superseded) return { ok: false, error: 'SUPERSEDED' }; // 서버가 이미 실패 처리했다
    const error = e?.message ?? String(e);
    // RUN_FINISH 가 오류로 돌아온 경우도 알린다(안 알리면 요청이 running 으로 남아 30초 뒤 TIMEOUT). 이미 끝난 요청이면 서버가 무시한다
    await send(MSG.RUN_FAIL, { requestId, reason: error }).catch(() => {});
    return { ok: false, error };
  } finally {
    clearInterval(timer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await bridge?.close().catch(() => {});
    try { closeApproval?.(requestId); } catch { /* 화면 콜백 오류는 무시 */ }
  }
}

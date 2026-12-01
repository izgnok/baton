import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const LIMIT = /usage limit|hit your limit|limit reached/i;

/**
 * claude -p 를 실행하고 stream-json 이벤트를 onEvent 로 넘긴다.
 * 보통은 stream-json 입력으로 첫 프롬프트를 쓰고 stdin 을 열어 둔다 — onInject 로 받은 함수로 실행 중에 글을 더 넣을 수 있다.
 * 넣은 글이 모두 되돌아온(isReplay) 뒤의 result 에서 stdin 을 닫는다. 본문이 / 로 시작하면(스킬·명령) 예전처럼 텍스트로 넣고 끼워 넣기는 없다
 * 살아 있는 백그라운드(ambient 아닌 것)가 남아 있으면 result 에서도 닫지 않고 rooms_answer_done 을 한 번 낸다. 새 이벤트가 idleCloseMs 동안 없으면
 * 살아 있는 백그라운드마다 stop_task 를 보내고 stdin 을 닫는다. claude -p 는 백그라운드가 남으면 stdin 이 닫혀도 안 끝나므로, idleKillMs 안에 안 끝나면 프로세스를 죽인다(답은 이미 나왔으니 결과는 성공으로 돌려준다)
 * onControl(fn): fn(subtype, payload) 로 제어 요청(stop_task 등)을 보내고 응답을 기다린다 — 실패는 Error(error|TIMEOUT|NOT_RUNNING)
 * @param {{cwd: string, prompt: string, sessionId?: string, fork?: boolean, addDirs?: string[], systemPrompt?: string,
 *   mcpConfigPath?: string, permissionMode?: string, model?: string, effort?: string, env?: Record<string, string>, allowedTools?: string[], tools?: string[],
 *   onEvent?: (e: object) => void,
 *   onInject?: (inject: (text: string, uuid?: string) => boolean) => void,
 *   onControl?: (control: (subtype: string, payload?: object) => Promise<object>) => void, idleCloseMs?: number, idleKillMs?: number, controlTimeoutMs?: number,
 *   claudeBin?: string, signal?: AbortSignal}} opts
 * @returns {Promise<{sessionId: string|null, result: string, permissionDenials: unknown[]}>}
 */
export function runClaude({
  cwd, prompt, sessionId, fork = false, addDirs = [], systemPrompt, mcpConfigPath, permissionMode, model, effort, env = {}, allowedTools = [], tools = [],
  onEvent = () => {}, onInject, onControl, idleCloseMs = 30 * 60 * 1000, idleKillMs = 10000, controlTimeoutMs = 10000, claudeBin = process.env.CLAUDE_BIN || 'claude', signal,
}) {
  // --forward-subagent-text: 서브에이전트의 글·도구 사용을 parent_tool_use_id 와 함께 받는다
  const streamInput = !prompt.trimStart().startsWith('/');
  const args = ['-p', ...(streamInput ? ['--input-format', 'stream-json'] : []), '--output-format', 'stream-json', '--verbose',
    ...(streamInput ? ['--replay-user-messages'] : []), '--forward-subagent-text',
    ...(tools.length ? ['--tools', tools.join(',')] : ['--chrome'])]; // -p 에선 Claude in Chrome 이 기본으로 꺼져 있다(확장이 없는 맥은 도구가 연결 실패로 답할 뿐). 도구를 정해 주면(사이드 채팅) 붙이지 않는다
  if (sessionId) args.push('--resume', sessionId);
  if (sessionId && fork) args.push('--fork-session'); // 이어 받되 새 세션으로 갈라진다
  for (const d of addDirs) args.push('--add-dir', d);
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath, '--permission-prompt-tool', 'mcp__rooms__approve');
  if (permissionMode) args.push('--permission-mode', permissionMode);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  // 선택 창(AskUserQuestion)은 승인 다리(--permission-prompt-tool)로 받아 채팅 안 질문 카드로 묻는다. 다리가 없는 실행은 답할 곳이 없어 막는다
  if (!mcpConfigPath) args.push('--disallowedTools', 'AskUserQuestion');
  if (allowedTools.length) args.push('--allowedTools', ...allowedTools);

  return new Promise((resolve, reject) => {
    let seenSession = null;
    let resultLine = null;
    let stderr = '';
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const failWith = (code) => {
      const err = new Error(code);
      err.sessionId = seenSession;
      err.stderr = stderr.slice(-2000);
      return err;
    };

    // 텍스트 입력은 프롬프트를 쓰고 바로 닫는다. stream-json 입력은 result 뒤에 닫는다
    // API 키가 있으면 구독 대신 API 요금이 나가므로 빼고 실행한다
    const childEnv = { ...process.env, ...env };
    for (const k of API_KEY_VARS) delete childEnv[k];
    const child = spawn(claudeBin, args, { cwd, env: childEnv, signal });
    child.on('error', (e) => done(reject, failWith(e.name === 'AbortError' ? 'CLAUDE_KILLED' : 'CLAUDE_NOT_FOUND')));
    child.stdin.on('error', () => {});
    const sent = new Set(); // stdin 에 쓴 메시지 uuid
    const replayed = new Set(); // 그중 claude 가 읽었다고 되돌려 준 것
    let stdinClosed = false;
    let alive = []; // 살아 있는 백그라운드(ambient 아닌 것)의 task_id
    let idleKilled = false;
    let killTimer = null;
    let answerDone = false;
    let idleTimer = null;
    const pending = new Map(); // request_id → {resolve, reject, timer}
    let ctlSeq = 0;
    const closeStdin = () => {
      stdinClosed = true;
      clearTimeout(idleTimer);
      child.stdin.end();
    };
    // 한참 조용하다: 백그라운드를 멈추라고 하고 닫는다. 그래도 안 끝나면 죽인다
    const idleClose = () => {
      if (stdinClosed) return;
      for (const id of alive) control('stop_task', { task_id: id }).catch(() => {});
      closeStdin();
      killTimer = setTimeout(() => { idleKilled = true; child.kill(); }, idleKillMs);
      killTimer.unref();
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      if (stdinClosed) return;
      idleTimer = setTimeout(idleClose, idleCloseMs);
      idleTimer.unref();
    };
    const control = (subtype, payload = {}) => new Promise((resolve, reject) => {
      if (stdinClosed || !child.stdin.writable) return reject(new Error('NOT_RUNNING'));
      const id = `ctl-${++ctlSeq}`;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('TIMEOUT')); }, controlTimeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype, ...payload } })}\n`);
    });
    const writeUser = (text, uuid = randomUUID()) => {
      sent.add(uuid);
      child.stdin.write(`${JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: text } })}\n`);
    };
    if (streamInput) {
      writeUser(prompt);
      onInject?.((text, uuid) => {
        if (stdinClosed || !child.stdin.writable) return false;
        writeUser(text, uuid);
        return true;
      });
      onControl?.(control);
      armIdle();
    } else {
      child.stdin.end(prompt);
    }
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'control_response') { // 제어 요청의 응답 — 화면으로 넘기지 않는다
        const r = ev.response ?? {};
        const p = pending.get(r.request_id);
        if (!p) return;
        pending.delete(r.request_id);
        clearTimeout(p.timer);
        if (r.subtype === 'error') p.reject(new Error(r.error ?? 'CONTROL_ERROR'));
        else p.resolve(r.response ?? {});
        return;
      }
      armIdle();
      if (!seenSession && ev.session_id) seenSession = ev.session_id;
      if (ev.type === 'system' && ev.subtype === 'background_tasks_changed') {
        alive = (ev.tasks ?? []).filter((t) => t.ambient !== true).map((t) => String(t.task_id));
      }
      let firstAnswer = false;
      if (ev.type === 'user' && ev.isReplay) {
        replayed.add(ev.uuid);
        // 끼워 넣은 글(uuid inject-<요청 id>)을 Claude 가 읽은 순간을 알린다 — 화면은 그 뒤 답을 그 말풍선 아래로 옮긴다
        const m = /^inject-(\d+)$/.exec(String(ev.uuid ?? ''));
        if (m) try { onEvent({ type: 'rooms_inject_read', injectId: Number(m[1]) }); } catch (e) { console.error('onEvent 실패', e); }
        return;
      }
      if (ev.type === 'result') {
        resultLine = ev;
        // 쓴 글을 모두 읽은 뒤의 result 만 끝이다. 아직 못 읽은 글이 있으면 열어 두고 다음 result 에서 다시 본다
        if (streamInput && !stdinClosed && [...sent].every((u) => replayed.has(u))) {
          if (alive.length === 0) closeStdin();
          else if (!answerDone) { answerDone = true; firstAnswer = true; } // 백그라운드가 남았으니 열어 둔다
        }
      }
      try { onEvent(ev); } catch (e) { console.error('onEvent 실패', e); } // 전달 실패가 실행을 멈추지 않게
      if (firstAnswer) try { onEvent({ type: 'rooms_answer_done' }); } catch (e) { console.error('onEvent 실패', e); }
    });

    child.on('close', (code, sig) => {
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('NOT_RUNNING')); }
      pending.clear();
      const failed = code !== 0 || resultLine?.is_error;
      if (failed && LIMIT.test(`${resultLine?.result ?? ''}\n${stderr}`)) return done(reject, failWith('USAGE_LIMIT'));
      const ended = (r) => ({ sessionId: seenSession, result: r.result, permissionDenials: r.permission_denials ?? [] });
      if (idleKilled && resultLine && !resultLine.is_error) return done(resolve, ended(resultLine)); // 답은 이미 나왔다
      if (sig) return done(reject, failWith('CLAUDE_KILLED'));
      if (code !== 0) return done(reject, failWith(`CLAUDE_EXIT_${code}`));
      if (!resultLine) return done(reject, failWith('NO_RESULT'));
      if (resultLine.is_error) return done(reject, failWith('CLAUDE_ERROR'));
      done(resolve, ended(resultLine));
    });
  });
}

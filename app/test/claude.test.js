import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaude } from '../main/runner/claude.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FAKE = path.join(fx, 'fake-claude.mjs');
const SID = '11111111-2222-3333-4444-555555555555';
const lines = (name) => fs.readFileSync(path.join(fx, name), 'utf8').split('\n').filter(Boolean);

let tmp;
before(() => {
  fs.chmodSync(FAKE, 0o755);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-claude-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// 가짜 claude 로 실행하고 이벤트·기록을 같이 돌려준다
async function run(stream, { env = {}, ...opts } = {}) {
  const record = path.join(tmp, `rec-${Math.random().toString(36).slice(2)}.json`);
  const set = { FAKE_STREAM: path.join(fx, stream), FAKE_RECORD: record, ...env };
  Object.assign(process.env, set);
  const events = [];
  try {
    const result = await runClaude({
      cwd: tmp, prompt: '프롬프트\n두 줄', claudeBin: FAKE, onEvent: (e) => events.push(e), ...opts,
    });
    return { result, events, rec: JSON.parse(fs.readFileSync(record, 'utf8')) };
  } catch (err) {
    err.events = events;
    throw err;
  } finally {
    for (const k of Object.keys(set)) delete process.env[k];
  }
}

test('성공: 이벤트 수·sessionId·result, stdin 으로 프롬프트, resume 없음', async () => {
  const { result, events, rec } = await run('stream-ok.jsonl');
  assert.equal(events.length, lines('stream-ok.jsonl').length);
  assert.deepEqual(result, { sessionId: SID, result: 'ok', permissionDenials: [] });
  assert.equal(rec.stdin, '프롬프트\n두 줄');
  assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(tmp));
  assert.deepEqual(rec.argv, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--forward-subagent-text', '--chrome', '--disallowedTools', 'AskUserQuestion']);
});

test('옵션은 각각 정확한 인자로 들어간다', async () => {
  const { rec } = await run('stream-ok.jsonl', {
    sessionId: 'abc', addDirs: ['/r1', '/r2'], systemPrompt: '목차', mcpConfigPath: '/m.json', permissionMode: 'manual',
  });
  assert.deepEqual(rec.argv, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--forward-subagent-text', '--chrome', '--resume', 'abc',
    '--add-dir', '/r1', '--add-dir', '/r2', '--append-system-prompt', '목차',
    '--mcp-config', '/m.json', '--permission-prompt-tool', 'mcp__rooms__approve',
    '--permission-mode', 'manual', // 승인 다리가 있으면 선택 창(AskUserQuestion)을 막지 않는다
  ]);
});

test('fork 면 --resume 뒤에 --fork-session, 세션이 없으면 붙이지 않는다', async () => {
  const withSession = (await run('stream-ok.jsonl', { sessionId: 'abc', fork: true })).rec.argv;
  assert.deepEqual(withSession.slice(withSession.indexOf('--resume'), withSession.indexOf('--resume') + 3), ['--resume', 'abc', '--fork-session']);
  assert.equal((await run('stream-ok.jsonl', { sessionId: 'abc' })).rec.argv.includes('--fork-session'), false);
  assert.equal((await run('stream-ok.jsonl', { fork: true })).rec.argv.includes('--fork-session'), false);
});

test('env 는 환경 변수에 더해지고, allowedTools 는 한 개씩 인자로 들어간다', async () => {
  const { rec } = await run('stream-ok.jsonl', {
    env: { EXTRA_FLAG: 'on' }, allowedTools: ['mcp__rooms__git_read', 'Read(//a/**)'],
  });
  assert.deepEqual(rec.argv, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--forward-subagent-text', '--chrome', '--disallowedTools', 'AskUserQuestion', '--allowedTools', 'mcp__rooms__git_read', 'Read(//a/**)',
  ]);
  assert.equal(rec.extraFlag, 'on');
});

test('model·effort 는 있을 때만 --model·--effort 로, 빈 값이면 안 붙는다', async () => {
  const withBoth = await run('stream-ok.jsonl', { model: 'opus', effort: 'high' });
  assert.deepEqual(withBoth.rec.argv, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--forward-subagent-text', '--chrome', '--model', 'opus', '--effort', 'high', '--disallowedTools', 'AskUserQuestion']);
  const empty = await run('stream-ok.jsonl', { model: '', effort: undefined });
  assert.equal(empty.rec.argv.includes('--model') || empty.rec.argv.includes('--effort'), false);
});

test('API 키 환경 변수는 자식에게 넘기지 않는다(env 옵션으로 줘도)', async () => {
  const { rec } = await run('stream-ok.jsonl', {
    env: { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_AUTH_TOKEN: 'tok-test' },
  });
  assert.equal(rec.apiKey, null);
  assert.equal(rec.authToken, null);
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'sk-parent' });
  try { assert.equal((await run('stream-ok.jsonl', { env: { EXTRA_FLAG: 'x' } })).rec.apiKey, null); } finally { delete process.env.ANTHROPIC_API_KEY; }
});

test('중간에 죽으면 CLAUDE_EXIT_1, 그 전 이벤트와 sessionId 는 남는다', async () => {
  await assert.rejects(run('stream-crash.jsonl', { env: { FAKE_EXIT: '1', FAKE_STDERR: 'boom' } }), (err) => {
    assert.equal(err.message, 'CLAUDE_EXIT_1');
    assert.equal(err.events.length, 2);
    assert.equal(err.sessionId, SID);
    assert.equal(err.stderr, 'boom');
    return true;
  });
});

test('result 없이 정상 종료하면 NO_RESULT', async () => {
  await assert.rejects(run('stream-crash.jsonl'), { message: 'NO_RESULT' });
});

test('한도 초과는 USAGE_LIMIT, 일반 오류는 CLAUDE_ERROR', async () => {
  await assert.rejects(run('stream-limit.jsonl'), { message: 'USAGE_LIMIT' });
  await assert.rejects(run('stream-limit.jsonl', { env: { FAKE_EXIT: '1' } }), { message: 'USAGE_LIMIT' });
  await assert.rejects(run('stream-error.jsonl'), { message: 'CLAUDE_ERROR' });
});

test('stderr 의 한도 문구도 USAGE_LIMIT', async () => {
  await assert.rejects(
    run('stream-crash.jsonl', { env: { FAKE_EXIT: '1', FAKE_STDERR: 'You hit your limit' } }),
    { message: 'USAGE_LIMIT' },
  );
});

test('없는 바이너리는 CLAUDE_NOT_FOUND', async () => {
  await assert.rejects(
    runClaude({ cwd: tmp, prompt: 'x', claudeBin: path.join(tmp, 'no-such-claude') }),
    { message: 'CLAUDE_NOT_FOUND' },
  );
});

test('파싱 안 되는 줄이 섞여도 계속 진행하고 permission_denials 를 돌려준다', async () => {
  const { result, events } = await run('stream-garbage.jsonl');
  assert.equal(events.length, 3);
  assert.equal(result.result, 'ok');
  assert.deepEqual(result.permissionDenials, [{ tool_name: 'Bash' }]);
});

test('AbortSignal 로 중단하면 CLAUDE_KILLED', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(run('stream-ok.jsonl', { signal: ac.signal }), { message: 'CLAUDE_KILLED' });
});

test('stream-json 입력: 첫 프롬프트는 uuid 가 붙은 user 메시지 한 줄, isReplay 이벤트는 onEvent 로 안 넘긴다', async () => {
  const { events, rec } = await run('stream-ok.jsonl');
  assert.equal(rec.stdin, '프롬프트\n두 줄'); // 가짜 claude 가 첫 메시지의 content 를 기록한다
  assert.equal(events.filter((e) => e.type === 'user').length, 0);
  assert.equal(events.length, lines('stream-ok.jsonl').length);
});

test('끼워 넣기: 실행 중 넣은 글이 읽히고, 모두 되돌아온 result 에서 stdin 이 닫히며 그 뒤 inject 는 false', async () => {
  const out = path.join(tmp, 'inject-out.json');
  let inject;
  await run('stream-ok.jsonl', {
    env: { FAKE_INJECT_WAIT: '30', FAKE_INJECT_OUT: out },
    onInject: (fn) => { inject = fn; },
  });
  assert.equal(typeof inject, 'function');
  // 이미 끝났다(stdin 닫힘)
  assert.equal(inject('늦은 글'), false);
});

test('끼워 넣기: 글을 넣고 result 가 먼저 와도 아직 안 읽힌 글이 있으면 stdin 을 열어 두고 다음 result 에서 닫는다', async () => {
  const out = path.join(tmp, 'inject-out2.json');
  const { events } = await run('stream-ok.jsonl', {
    env: { FAKE_INJECT_OUT: out },
    onInject: (inject) => assert.equal(inject('추가 글', 'inject-7'), true),
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['추가 글']);
  assert.equal(events.filter((e) => e.type === 'result').length, 2); // 새 차례로 한 번 더 답했다
  assert.equal(events.filter((e) => e.type === 'user').length, 0);
  // 읽은 순간을 알린다(uuid inject-<요청 id>) — 두 result 사이에 온다
  const read = events.findIndex((e) => e.type === 'rooms_inject_read');
  assert.deepEqual(events[read], { type: 'rooms_inject_read', injectId: 7 });
  assert.ok(read > events.findIndex((e) => e.type === 'result'));
});

test('끼워 넣기: 첫 result 전에 읽힌 글은 result 한 번으로 끝난다', async () => {
  const out = path.join(tmp, 'inject-out3.json');
  const { events } = await run('stream-ok.jsonl', {
    env: { FAKE_INJECT_WAIT: '3000', FAKE_INJECT_OUT: out },
    onInject: (inject) => inject('중간에 넣음'),
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['중간에 넣음']);
  assert.equal(events.filter((e) => e.type === 'result').length, 1);
});

test('슬래시 명령은 예전처럼 텍스트로 넣고 끼워 넣기 함수를 주지 않는다', async () => {
  let called = false;
  const { rec } = await run('stream-ok.jsonl', { prompt: '/compact', onInject: () => { called = true; } });
  assert.equal(rec.stdin, '/compact');
  assert.deepEqual(rec.argv, ['-p', '--output-format', 'stream-json', '--verbose', '--forward-subagent-text', '--chrome', '--disallowedTools', 'AskUserQuestion']);
  assert.equal(called, false);
});

// --- 백그라운드 작업·제어 요청: 이벤트를 흘리고 제어 요청에 답하는 가짜 claude (테스트가 직접 만든다) ---
const BG_FAKE_SRC = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const E = (k) => JSON.parse(process.env[k] ?? '[]');
// FAKE_HOLD: 진짜 claude -p 처럼 stdin 이 닫혀도 백그라운드가 남아 있으면 안 끝난다.
//   'stop' 이면 stop_task 를 받은 뒤(와 stdin 닫힘 뒤)에만, 'never' 면 stop_task 를 무시하고 죽일 때까지 산다
if (process.env.FAKE_PID_LOG) fs.writeFileSync(process.env.FAKE_PID_LOG, String(process.pid));
let first = true;
let stopped = false;
let inputClosed = false;
const hold = process.env.FAKE_HOLD;
const maybeExit = () => { if (hold === 'stop' && stopped && inputClosed) process.exit(0); };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'user' && first) {
    first = false;
    out({ type: 'user', uuid: m.uuid, isReplay: true, message: m.message });
    E('FAKE_PRE').forEach(out);
  } else if (m.type === 'control_request') {
    fs.appendFileSync(process.env.FAKE_CTL_LOG, line + '\\n');
    const id = m.request_id;
    if (m.request?.subtype === 'stop_task' && hold !== 'never') stopped = true;
    if (process.env.FAKE_CTL === 'ok') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { stopped: true } } });
      E('FAKE_AFTER_STOP').forEach(out);
      maybeExit();
    } else if (process.env.FAKE_CTL === 'error') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'no such task' } });
    }
  }
}).on('close', () => {
  inputClosed = true;
  if (!hold) process.exit(0);
  setInterval(() => {}, 1000); // 붙들려 있는 동안 프로세스가 끝나지 않게
  maybeExit();
});
`;
const SID_EV = { session_id: SID };
const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'ok', permission_denials: [], ...SID_EV };
const bgChanged = (...tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks, ...SID_EV });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 3000) {
  for (const t = Date.now(); !cond(); await sleep(20)) if (Date.now() - t > ms) throw new Error('waitFor 시간 초과');
}

// 백그라운드 가짜 claude 로 실행한다. 반환 값의 finished 는 실행이 끝났는지, ctl 은 제어 요청 함수다
function runBg({ pre, afterStop = [], ctl = 'ok', hold = '', ...opts }) {
  const bin = path.join(tmp, 'fake-bg-claude.mjs');
  fs.writeFileSync(bin, BG_FAKE_SRC, { mode: 0o755 });
  const log = path.join(tmp, `ctl-${Math.random().toString(36).slice(2)}.log`);
  fs.writeFileSync(log, '');
  const events = [];
  const pidLog = path.join(tmp, `pid-${Math.random().toString(36).slice(2)}.txt`);
  const h = { events, ctl: null, finished: false, log, pidLog };
  h.promise = runClaude({
    cwd: tmp, prompt: 'hi', claudeBin: bin, onEvent: (e) => events.push(e), onControl: (fn) => { h.ctl = fn; },
    env: { FAKE_PRE: JSON.stringify(pre), FAKE_AFTER_STOP: JSON.stringify(afterStop), FAKE_CTL: ctl, FAKE_CTL_LOG: log, FAKE_HOLD: hold, FAKE_PID_LOG: pidLog },
    ...opts,
  }).finally(() => { h.finished = true; });
  h.requests = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return h;
}
const count = (events, type) => events.filter((e) => e.type === type).length;

test('백그라운드가 남으면 result 에서 stdin 을 닫지 않고 rooms_answer_done 을 한 번, 다 끝난 뒤 result 에서 닫힌다', async () => {
  const h = runBg({ pre: [bgChanged({ task_id: 't1', task_type: 'local_bash', description: 'dev' }), RESULT], afterStop: [bgChanged(), RESULT] });
  await waitFor(() => count(h.events, 'rooms_answer_done') === 1);
  await sleep(300);
  assert.equal(h.finished, false); // stdin 이 열려 있어 가짜 claude 가 안 끝난다
  // result 를 넘긴 뒤에 answer_done 이 온다
  assert.deepEqual(h.events.map((e) => e.type).slice(-3), ['system', 'result', 'rooms_answer_done']);
  assert.deepEqual(await h.ctl('stop_task', { task_id: 't1' }), { stopped: true });
  const r = await h.promise; // 두 번째 result 에서 닫혀 끝난다
  assert.equal(r.result, 'ok');
  assert.equal(count(h.events, 'result'), 2);
  assert.equal(count(h.events, 'rooms_answer_done'), 1);
  assert.equal(count(h.events, 'control_response'), 0); // 제어 응답은 넘기지 않는다
  assert.deepEqual(h.requests(), [{ type: 'control_request', request_id: 'ctl-1', request: { subtype: 'stop_task', task_id: 't1' } }]);
});

test('ambient 백그라운드는 세지 않는다 — result 에서 바로 닫히고 answer_done 도 없다', async () => {
  const h = runBg({ pre: [bgChanged({ task_id: 'a', task_type: 'monitor_ws', description: 'live', ambient: true }), RESULT] });
  await h.promise;
  assert.equal(count(h.events, 'rooms_answer_done'), 0);
});

test('제어 요청: error 응답은 Error(error), 응답이 없으면 TIMEOUT, 끝난 뒤엔 NOT_RUNNING', async () => {
  const h = runBg({ pre: [bgChanged({ task_id: 't1', task_type: 'local_bash', description: 'd' }), RESULT], ctl: 'error', idleCloseMs: 600 });
  await waitFor(() => h.ctl && count(h.events, 'rooms_answer_done') === 1);
  await assert.rejects(h.ctl('stop_task', { task_id: 'zz' }), { message: 'no such task' });
  const silent = runBg({ pre: [bgChanged({ task_id: 't1', task_type: 'local_bash', description: 'd' }), RESULT], ctl: 'silent', idleCloseMs: 600, controlTimeoutMs: 100 });
  await waitFor(() => silent.ctl && count(silent.events, 'rooms_answer_done') === 1);
  await assert.rejects(silent.ctl('stop_task', { task_id: 't1' }), { message: 'TIMEOUT' });
  await Promise.all([h.promise, silent.promise]); // 유휴 닫기로 끝난다
  await assert.rejects(h.ctl('stop_task', { task_id: 't1' }), { message: 'NOT_RUNNING' });
});

test('tools 를 주면 --tools 로 넘기고 --chrome 은 붙이지 않는다', async () => {
  const { rec } = await run('stream-ok.jsonl', { tools: ['Read', 'Grep'] });
  const i = rec.argv.indexOf('--tools');
  assert.ok(i > 0);
  assert.equal(rec.argv[i + 1], 'Read,Grep');
  assert.ok(!rec.argv.includes('--chrome'));
});

test('유휴 닫기: 백그라운드가 남은 채 idleCloseMs 동안 새 이벤트가 없으면 stdin 을 닫아 끝난다', async () => {
  const h = runBg({ pre: [bgChanged({ task_id: 't1', task_type: 'local_agent', description: 'd' }), RESULT], idleCloseMs: 300 });
  await h.promise;
  assert.equal(count(h.events, 'rooms_answer_done'), 1);
});

const alivePid = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('유휴 닫기(A6): stdin 이 닫혀도 안 끝나는 claude 에는 살아 있는 백그라운드마다 stop_task 를 보낸 뒤 닫아 정상 종료시킨다', async () => {
  const h = runBg({
    pre: [bgChanged({ task_id: 't1', task_type: 'local_bash', description: 'a' }, { task_id: 't2', task_type: 'local_agent', description: 'b' }, { task_id: 'amb', task_type: 'monitor_ws', description: 'c', ambient: true }), RESULT],
    idleCloseMs: 200, idleKillMs: 5000, hold: 'stop',
  });
  const t0 = Date.now();
  const r = await h.promise;
  assert.equal(r.result, 'ok');
  assert.ok(Date.now() - t0 < 4000, '죽이기 전에 stop_task 로 끝났다');
  // ambient 아닌 것만, 각각 한 번
  assert.deepEqual(h.requests().map((q) => [q.request.subtype, q.request.task_id]), [['stop_task', 't1'], ['stop_task', 't2']]);
  assert.equal(alivePid(Number(fs.readFileSync(h.pidLog, 'utf8'))), false);
});

test('유휴 닫기(A6): stop_task 에도 안 끝나면 idleKillMs 뒤 프로세스를 죽이고, 이미 나온 답은 성공으로 돌려준다', async () => {
  const h = runBg({
    pre: [bgChanged({ task_id: 't1', task_type: 'local_bash', description: 'a' }), RESULT],
    idleCloseMs: 150, idleKillMs: 400, hold: 'never',
  });
  const t0 = Date.now();
  const r = await h.promise; // 죽이지 않으면 영원히 안 끝난다
  assert.ok(Date.now() - t0 >= 500, '닫은 뒤 idleKillMs 를 기다렸다');
  assert.equal(r.result, 'ok');
  assert.equal(count(h.events, 'rooms_answer_done'), 1);
  assert.deepEqual(h.requests().map((q) => q.request.task_id), ['t1']);
  assert.equal(alivePid(Number(fs.readFileSync(h.pidLog, 'utf8'))), false);
});

test('유휴 닫기(A6): idleCloseMs 가 지나기 전에는 stop_task 를 보내지 않는다', async () => {
  const h = runBg({ pre: [bgChanged({ task_id: 't1', task_type: 'local_bash', description: 'a' }), RESULT], idleCloseMs: 600, idleKillMs: 5000, hold: 'stop' });
  await waitFor(() => count(h.events, 'rooms_answer_done') === 1);
  await sleep(300);
  assert.equal(h.requests().length, 0); // 600ms 가 안 지났다
  await h.promise;
  assert.equal(h.requests().length, 1);
});

test('실제 claude (RUN_REAL_CLAUDE=1 일 때만)', { skip: !process.env.RUN_REAL_CLAUDE }, async () => {
  const r = await runClaude({ cwd: tmp, prompt: '답은 ok 한 단어로만.' });
  assert.ok(r.sessionId);
  assert.match(r.result, /ok/i);
});

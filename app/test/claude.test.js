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
    '--permission-mode', 'manual', '--disallowedTools', 'AskUserQuestion',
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

test('실제 claude (RUN_REAL_CLAUDE=1 일 때만)', { skip: !process.env.RUN_REAL_CLAUDE }, async () => {
  const r = await runClaude({ cwd: tmp, prompt: '답은 ok 한 단어로만.' });
  assert.ok(r.sessionId);
  assert.match(r.result, /ok/i);
});

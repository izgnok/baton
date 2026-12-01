// 화면 캡처 모드(BATON_SCREENSHOT=<폴더>). 임시 서버·가짜 데이터로 "찍을 장면"을 차례로 만들고,
// 그리는 일은 밖(shoot)이 맡는다. 장면 = { name, view, opts, dark, ui }
//   opts: 화면 전환 인자(window.__debug.go 와 같다), dark: 다크로 찍는지
//   ui: { codeDiffOpen?: boolean, scrollTo?: 'top'|'codeCard', composer?: string, pastedImage?: boolean } — 같은 화면에서 이어 찍을 때 바뀐 것만 적는다
// 앞 장면과 view·opts·dark 가 같으면 shoot 은 화면을 다시 열지 않고 상태를 이어 간다
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MSG } from '@baton/shared/protocol.js';
import { createServerClient, signup } from './serverClient.js';
import { saveConfig } from './localConfig.js';
import { ensureWorktree, worktreePath } from './runner/worktree.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (text) => Buffer.from(text).toString('base64');
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='; // 1x1 png

const MD_FIND = [
  '결제 모듈에서 타임아웃을 처리하는 위치를 찾아봤어요.',
  '',
  '## 찾은 위치',
  '',
  '- `src/payment/timeout.js` — 타임아웃 값 정의 (기본 5초)',
  '- `src/payment/client.js:42` — 요청 중단 처리',
  '',
  '```js',
  'const controller = new AbortController();',
  'setTimeout(() => controller.abort(), PAYMENT_TIMEOUT_MS);',
  '```',
].join('\n');
const MD_DONE = [
  '정리해서 @outputs/정리.md 에 남겼어요. 재시도 정책도 같이 볼까요?',
  '',
  '@outputs/응답시간.html',
  '',
  '참고로 <img src=x onerror=alert(1)> 같은 태그는 실행되지 않고 글자로 보여요.',
].join('\n');
const MD_SUMMARY = [
  '# 결제 타임아웃 정리',
  '',
  '## 현재 동작',
  '',
  '- 타임아웃은 **5초**, 재시도는 없음',
  '- 실패하면 사용자에게 "결제 실패" 만 보임',
  '',
  '## 다음 할 일',
  '',
  '1. 타임아웃 값을 설정으로 분리',
  '2. 재시도 정책 정하기',
  '3. 실패 사유를 화면에 구분해서 보여 주기',
  '',
  '| 위치 | 내용 |',
  '|---|---|',
  '| `timeout.js` | 값 정의 |',
  '| `client.js` | 중단 처리 |',
].join('\n');
const DIFF = [
  'diff --git a/src/payment/timeout.js b/src/payment/timeout.js',
  'index 1a2b3c4..5d6e7f8 100644',
  '--- a/src/payment/timeout.js',
  '+++ b/src/payment/timeout.js',
  '@@ -1,3 +1,4 @@',
  ' // 결제 타임아웃',
  '-export const PAYMENT_TIMEOUT_MS = 5000;',
  '+export const PAYMENT_TIMEOUT_MS = Number(process.env.PAYMENT_TIMEOUT_MS ?? 5000);',
  '+export const PAYMENT_RETRY = 2;',
  ' export default PAYMENT_TIMEOUT_MS;',
].join('\n');
const HTML_REPORT = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:sans-serif;padding:24px;color:#191F28}h1{color:#3182F6}.card{background:#F2F4F6;border-radius:16px;padding:16px;margin-top:12px}
</style></head><body><h1>결제 타임아웃 보고서</h1><div class="card">평균 응답 3.2초, 상위 1% 는 5초 초과</div>
<div class="card">밖에서 올린 HTML 이라 아래 스크립트는 실행되지 않아요</div>
<script>document.body.append('스크립트가 실행됨')</script></body></html>`;

// 답 안 시각화 카드: 스크립트로 그린 막대(캡처는 네트워크 없이 돌아야 해서 라이브러리 없이)
const HTML_CHART = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;font-family:-apple-system,sans-serif;color:#2B2925;background:transparent}
@media (prefers-color-scheme:dark){body{color:#ECE8E1}}
h3{margin:0 0 12px;font-size:14px}.row{display:flex;align-items:center;gap:8px;margin:6px 0;font-size:12px}
.bar{height:14px;background:#2F6F5E;border-radius:3px}.n{width:56px}
</style></head><body><h3>시간대별 평균 응답(초)</h3><div id="c"></div><script>
const d=[['09시',1.8],['12시',3.2],['15시',2.6],['18시',4.1],['21시',2.2]];
document.getElementById('c').innerHTML=d.map(([k,v])=>'<div class="row"><span class="n">'+k+'</span><div class="bar" style="width:'+(v*60)+'px" title="'+v+'초"></div><span>'+v+'</span></div>').join('');
</script></body></html>`;

function git(args, cwd) {
  const who = { GIT_AUTHOR_NAME: 'cap', GIT_AUTHOR_EMAIL: 'cap@example.com', GIT_COMMITTER_NAME: 'cap', GIT_COMMITTER_EMAIL: 'cap@example.com' };
  return execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, ...who, GIT_TERMINAL_PROMPT: '0' } });
}

/** 서버를 띄우고 환경을 잡는다. 설정을 읽기 전에 불러야 한다 */
export async function startCapture(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-capture-'));
  process.env.BATON_HOME ||= path.join(tmp, 'home');
  // 실제 claude 설정을 읽지 않도록 가짜 claude 를 쓴다
  const fake = path.join(tmp, 'claude');
  fs.writeFileSync(fake, `#!/bin/sh\necho '{"loggedIn":true,"email":"jihwan@example.com","orgName":"예시 팀","subscriptionType":"team"}'\n`, { mode: 0o755 });
  process.env.CLAUDE_BIN = fake;
  // 실제 ~/.claude 의 스킬 이름이 캡처에 나오지 않게 가짜 설정 폴더를 쓴다
  const claudeDir = path.join(tmp, 'claude-config');
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  fs.mkdirSync(path.join(claudeDir, 'skills', 'summarize'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'skills', 'summarize', 'SKILL.md'), '---\nname: summarize\ndescription: 긴 글을 세 줄로 요약해요\n---\n');
  fs.mkdirSync(path.join(claudeDir, 'skills', 'review-pr'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'skills', 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: 변경한 코드를 검토해요\n---\n');
  // 내 PC 레포 목록에 payment-api·payment-web 이 있는 상태(방에 레포가 생기면 자동으로 이어진다)
  const mine = path.join(tmp, 'payment-api');
  const originPath = path.join(tmp, 'origin.git');
  const webMine = path.join(tmp, 'payment-web');
  const webOrigin = path.join(tmp, 'web-origin.git');
  saveConfig({
    serverUrl: null, token: null, rooms: {},
    repoIndex: { scannedAt: Date.now() - 3600 * 1000, repos: [
      { path: mine, name: 'payment-api', remoteUrl: originPath },
      { path: webMine, name: 'payment-web', remoteUrl: webOrigin },
    ] },
  });
  const { startServer } = await import('../../server/src/index.js');
  const server = await startServer({ port: 0, dataDir: path.join(tmp, 'data') });
  const url = `http://localhost:${server.port}`;
  const clients = [];
  let hb = null;

  async function run({ handlers, emit, getClient, shoot }) {
    const waitFor = async (fn, what) => {
      for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(100); }
      throw new Error(`대기 시간 초과: ${what}`);
    };
    const scene = (name, view, opts = {}, ui = {}, dark = false) => ({ name, view, opts, dark, ui });

    await handlers.logout(); // 로그아웃 상태에서 시작(env 로 받은 폴더에 예전 로그인이 있을 수 있다)
    await shoot(scene('01-login', 'login', { serverUrl: url }));

    // 사용자 A 는 앱 처리기로 가입한다
    await handlers.signup({ serverUrl: url, email: 'jihwan@example.com', password: 'password1', name: '지환' });
    await waitFor(() => getClient()?.connected, 'A 연결');

    // 사용자 B 는 스크립트 클라이언트
    const bSession = await signup(url, { email: 'haeun@example.com', password: 'password1', name: '하은' });
    const b = createServerClient({ serverUrl: url, token: bSession.token });
    clients.push(b);
    await waitFor(() => b.connected, 'B 연결');
    const cSession = await signup(url, { email: 'minsu@example.com', password: 'password1', name: '민수' });
    const c = createServerClient({ serverUrl: url, token: cSession.token });
    clients.push(c);
    await waitFor(() => c.connected, 'C 연결');

    // 다른 사람이 만든 방: 공개 방은 내 방 목록 아래 "참가할 수 있는 방"에 보이고, 비공개 방은 보이지 않는다
    await c.request(MSG.ROOM_CREATE, { name: '디자인 시스템 모임' });
    const hidden = await c.request(MSG.ROOM_CREATE, { name: '비공개 기획 방' });
    await c.request(MSG.ROOM_SETTINGS, { roomId: hidden.id, isPublic: false });

    const room = await handlers.createRoom({ name: '결제 개선' });
    await b.request(MSG.ROOM_JOIN, { inviteCode: room.inviteCode });
    await c.request(MSG.ROOM_JOIN, { inviteCode: room.inviteCode });
    const roomId = room.id;
    // 멤버 탭의 연결 요약
    await b.request(MSG.MEMBER_STATUS, { roomId, status: { repos: ['payment-api'], readDirs: ['notes'], claude: true } });
    await c.request(MSG.MEMBER_STATUS, { roomId, status: { repos: [], readDirs: [], claude: false } });
    // 방 설정 모델·노력(방장 = A)
    await handlers.setRoomSettings({ roomId, defaultModel: 'claude-opus-5-5', defaultEffort: 'high' });
    const notes = path.join(tmp, 'notes');
    fs.mkdirSync(notes);

    // 레포: 둘 다 이 맥에 원본이 있다(payment-api 는 기준 release/15.7.0 → 작업 feature/ABC-123, payment-web 은 기준 develop 만)
    const origin = originPath;
    const work = path.join(tmp, 'work');
    git(['init', '--bare', '-b', 'main', origin]);
    git(['init', '-b', 'main', work]);
    fs.writeFileSync(path.join(work, 'README.md'), '# payment-api\n');
    fs.mkdirSync(path.join(work, 'src', 'payment'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'payment', 'timeout.js'), 'export const PAYMENT_TIMEOUT_MS = 5000;\n');
    fs.writeFileSync(path.join(work, 'src', 'payment', 'client.js'), 'export const send = () => {};\n');
    git(['add', '.'], work);
    git(['commit', '-m', 'init'], work);
    git(['remote', 'add', 'origin', origin], work);
    git(['push', '-u', 'origin', 'main'], work);
    git(['push', 'origin', 'main:refs/heads/release/15.7.0'], work);
    git(['clone', origin, mine]);
    const webWork = path.join(tmp, 'web-work');
    git(['init', '--bare', '-b', 'develop', webOrigin]);
    git(['init', '-b', 'develop', webWork]);
    fs.writeFileSync(path.join(webWork, 'README.md'), '# payment-web\n');
    git(['add', '.'], webWork);
    git(['commit', '-m', 'init'], webWork);
    git(['remote', 'add', 'origin', webOrigin], webWork);
    git(['push', '-u', 'origin', 'develop'], webWork);
    git(['clone', webOrigin, webMine]);
    await handlers.addReadDir({ roomId, path: notes });

    // B 가 받는 run.start 마다 차례로 시나리오를 돌린다
    const scripts = [];
    b.on(MSG.RUN_START, ({ runStart }) => { scripts.shift()?.(runStart); });
    const ask = (text, script) => new Promise((resolve, reject) => {
      scripts.push((rs) => script(rs).then(resolve, reject));
      b.request(MSG.CHAT_SEND, { roomId, text }).catch(reject);
    });
    const event = (requestId, ev) => b.request(MSG.RUN_EVENT, { requestId, event: ev });
    const text = (t) => ({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: t }] } });
    const tool = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const thinking = () => ({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } });
    const result = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
    // 서브에이전트 안의 이벤트는 parent_tool_use_id 가 붙어 온다
    const inner = (parent, ev) => ({ ...ev, parent_tool_use_id: parent });

    // 이전 기록이 더 있는 방(방을 열 때 500행만 불러온다): 맨 위 장면에 "이전 대화"가 보이도록 오래된 채팅을 먼저 쌓는다
    const send = [(text) => handlers.sendMessage({ roomId, text }), (text) => b.request(MSG.CHAT_SEND, { roomId, text }), (text) => c.request(MSG.CHAT_SEND, { roomId, text })];
    for (let i = 0; i < 600; i += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, j) => send[(i + j) % 3](`지난 논의 ${i + j + 1}번 메모`)));
    }
    await b.request(MSG.CHAT_SEND, { roomId, text: '결제 실패 원인부터 볼까요?' });
    await handlers.sendMessage({ roomId, text: '좋아요, 로그 먼저 확인해 봐요' });
    await c.request(MSG.CHAT_SEND, { roomId, text: '저는 재시도 쪽을 볼게요' });
    // 첨부가 붙은 사람 메시지(남의 말·내 말). 파일은 아래 첫 실행 결과의 공유 파일 inputs/ 에 있다
    await c.request(MSG.CHAT_SEND, { roomId, text: '실패 화면 캡처 올렸어요\n@inputs/실패-화면.png' });
    await handlers.sendMessage({ roomId, text: '서버 로그도 같이 봐주세요\n@inputs/서버-로그.txt' });
    await sleep(50);

    // 레포는 방 도구(room.repo_set)로만 만들어진다: Claude 가 첫 요청에서 정한 것으로 한다(기준 브랜치만, 작업 브랜치는 뒤에서)
    let repo1;
    await ask('@claude 결제 모듈에서 타임아웃 처리 위치 찾아줘', async ({ requestId, transcriptVersion }) => {
      repo1 = await b.request(MSG.ROOM_REPO_SET, { requestId, name: 'payment-api', remoteUrl: origin, baseBranch: 'release/15.7.0' });
      await b.request(MSG.ROOM_REPO_SET, { requestId, name: 'payment-web', remoteUrl: webOrigin, baseBranch: 'develop' });
      await event(requestId, text(MD_FIND));
      await event(requestId, tool('t1', 'Read', { file_path: '/Users/haeun/repos/payment-api/src/payment/timeout.js' }));
      await event(requestId, result('t1', 'export const PAYMENT_TIMEOUT_MS = 5000;'));
      await sleep(1500); // 생각 블록이 앞 이벤트로부터 몇 초 뒤에 온 것처럼 보이게
      await event(requestId, thinking());
      await event(requestId, tool('t2', 'Bash', { command: 'grep -rn "PAYMENT_TIMEOUT_MS" src/payment | head -20' }));
      await event(requestId, tool('a1', 'Agent', { description: '재시도 코드 위치 찾기', subagent_type: 'Explore', prompt: '재시도 로직이 있는 파일을 찾아줘' }));
      await event(requestId, inner('a1', text('재시도 관련 파일을 찾아볼게요.')));
      await event(requestId, inner('a1', tool('c1', 'Grep', { pattern: 'retry', path: 'src/payment' })));
      await event(requestId, inner('a1', result('c1', 'src/payment/client.js:58')));
      await event(requestId, inner('a1', text('재시도는 `client.js:58` 한 곳에만 있어요.')));
      await event(requestId, result('a1', '재시도는 src/payment/client.js:58 한 곳에만 있어요.'));
      await event(requestId, text(MD_DONE));
      await event(requestId, {
        type: 'rooms_code_changes',
        results: [{
          repoId: repo1.id, name: 'payment-api', branch: 'release/15.7.0', ahead: 1, truncated: false,
          files: [{ status: 'M', path: 'src/payment/timeout.js' }, { status: '??', path: 'docs/retry.md' }],
          diff: DIFF,
        }],
      });
      await b.request(MSG.RUN_FINISH, {
        requestId, transcriptVersion, sessionId: randomUUID(),
        // 방 컨텍스트 크기(머리줄)가 보이도록 마지막 답의 사용량을 넣는다
        transcript: `${JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 3, cache_read_input_tokens: 144500, output_tokens: 352 } } })}\n`,
        sharedChanges: [
          { path: 'inputs/실패-화면.png', contentBase64: PNG_1PX },
          { path: 'inputs/서버-로그.txt', contentBase64: b64('2026-11-30 14:05:09 ERROR payment timeout after 5000ms\n') },
          { path: 'memory/INDEX.md', contentBase64: b64('- [결제 타임아웃](timeout.md) — 기본 5초\n') },
          { path: 'outputs/정리.md', contentBase64: b64(MD_SUMMARY) },
          { path: 'inputs/report.html', contentBase64: b64(HTML_REPORT) },
          { path: 'outputs/응답시간.html', contentBase64: b64(HTML_CHART) },
        ],
      });
    });

    // 내 맥이 같은 원격의 원본을 찾아 잇고 나면, 방 작업 폴더가 이미 만들어진 상태로 둔다
    await waitFor(async () => {
      const { results } = await handlers.checkRepos({ roomId });
      return results.length === 2 && results.every((r) => r.localPath);
    }, '원본 자동 연결');
    await ensureWorktree({ sourcePath: mine, worktreePath: worktreePath(roomId, repo1), branch: 'release/15.7.0' });

    await ask('@claude 정리 문서 만들어줘', ({ requestId }) => b.request(MSG.RUN_FAIL, { requestId, reason: 'BRANCH_NOT_ON_REMOTE' }));

    // 실행 중 + 승인 대기 상태로 남겨 둔다(신호는 계속 보낸다)
    let runningId = 0;
    await ask('@claude 재시도 정책 초안도 써줘', async ({ requestId }) => {
      runningId = requestId;
      // 작업 브랜치를 정한다(방 도구 room_set_repo 가 성공하면 채팅에 남는 한 줄)
      await b.request(MSG.ROOM_REPO_SET, { requestId, repoId: repo1.id, remoteUrl: origin, baseBranch: 'release/15.7.0', workBranch: 'feature/ABC-123' });
      await event(requestId, { type: 'rooms_repo_set', text: 'payment-api를 release/15.7.0에서 feature/ABC-123으로 작업해요' });
      // 날것 이름이 읽기 쉬운 이름으로 보이는지(도구 찾기·레포 정하기)
      await event(requestId, tool('rt1', 'ToolSearch', { query: 'select:AskUserQuestion' }));
      await event(requestId, result('rt1', 'ok'));
      await event(requestId, tool('rt2', 'mcp__rooms__room_set_repo', { remoteUrl: origin, name: 'payment-api', baseBranch: 'release/15.7.0', workBranch: 'feature/ABC-123' }));
      await event(requestId, result('rt2', 'ok'));
      await event(requestId, thinking());
      await event(requestId, tool('r1', 'Agent', { description: '로그 확인', subagent_type: 'Explore', prompt: '결제 실패 로그를 확인해줘' }));
      await event(requestId, inner('r1', text('실패 로그를 확인하고 있어요.')));
      await event(requestId, inner('r1', tool('rc1', 'Read', { file_path: '/Users/haeun/repos/payment-api/logs/payment.log' })));
      await event(requestId, result('r1', 'Async agent launched successfully.'));
      await event(requestId, tool('r2', 'Bash', { command: 'grep -rn "timeout" src/payment --include=*.js | head -50' }));
      // 백그라운드 작업 칸: 돌고 있는 셸 1개 + 끝난 서브에이전트·셸 2개
      const bg = (ev) => event(requestId, { type: 'system', ...ev });
      // 상세 시트의 전체 설명(명령 원문)은 같은 tool_use_id 의 도구 입력에서 읽는다
      await event(requestId, tool('x1', 'Bash', { command: 'npm test -- --runInBand src/payment', run_in_background: true }));
      await bg({ subtype: 'task_started', task_id: 'bg-test', tool_use_id: 'x1', description: '결제 테스트 전체 실행', task_type: 'local_bash', is_backgrounded: true });
      await bg({ subtype: 'task_started', task_id: 'bg-agent', tool_use_id: 'x2', description: '재시도 코드 위치 찾기', task_type: 'local_agent', is_backgrounded: true });
      await bg({ subtype: 'task_started', task_id: 'bg-tail', tool_use_id: 'x3', description: 'tail -f logs/payment.log', task_type: 'local_bash', is_backgrounded: true });
      await bg({ subtype: 'task_notification', task_id: 'bg-agent', tool_use_id: 'x2', status: 'completed' });
      await bg({ subtype: 'task_updated', task_id: 'bg-tail', patch: { status: 'completed', end_time: Date.now() } });
      // 답이 끝난 뒤 끝나 새 답 블록을 만드는 셸(아래에서 끝낸다)
      await bg({ subtype: 'task_started', task_id: 'bg-build', tool_use_id: 'x4', description: '결제 모듈 빌드', task_type: 'local_bash', is_backgrounded: true });
      await bg({ subtype: 'background_tasks_changed', tasks: [
        { task_id: 'bg-test', task_type: 'local_bash', description: '결제 테스트 전체 실행', tool_use_id: 'x1' },
        { task_id: 'bg-build', task_type: 'local_bash', description: '결제 모듈 빌드', tool_use_id: 'x4' },
      ] });
      hb = setInterval(() => b.request(MSG.RUN_HEARTBEAT, { requestId }).catch(() => {}), 5000);
      await b.request(MSG.RUN_APPROVAL, { requestId, state: 'pending', toolName: 'Bash' });
    });
    // 실행 중에 끼워 넣은 요청 둘을 Claude 가 함께 읽은 상태: 두 말풍선이 붙고, 그 아래로 답(생각하는 중)이 이어지고, 상태 줄은 마지막에만
    for (const t of ['@claude 테스트도 같이 돌려 줘', '@claude 결과는 표로 정리해 줘']) {
      const m = await b.request(MSG.CHAT_SEND, { roomId, text: t });
      await b.request(MSG.REQUEST_INJECT, { requestId: m.id });
      await b.request(MSG.RUN_INJECTED, { requestId: runningId, injectId: m.id, ok: true });
      // claude 가 넣는 즉시 보내는 표시(이 시각부터 그 뒤 답이 이 말풍선 아래로)
      await event(runningId, { type: 'command_lifecycle', command_uuid: `inject-${m.id}`, state: 'queued' });
    }
    await handlers.sendMessage({ roomId, text: '확인했어요, 이어서 진행해 주세요' });
    // 대기 중이던 요청을 중단한 상태(다시 보내기 버튼)
    const queued = await handlers.sendMessage({ roomId, text: '@claude 이 내용도 문서에 넣어줘' });
    await handlers.cancelRequest({ requestId: queued.id });
    // 실행 중 요청 뒤에 대기 중인 내 요청(지금 보내기 버튼)
    await handlers.sendMessage({ roomId, text: '@claude 표 말고 목록으로 정리해줘' });
    await sleep(300);
    // 첫 답은 끝났고 백그라운드 셸만 도는 상태: 상태 줄이 "답 끝남 · 백그라운드 n개". 그 뒤 셸 하나가 끝나면 새 답 블록이 이어진다
    // (queued 요청을 만든 뒤에 보낸다 — 답이 끝난 요청이 있으면 새 Claude 요청은 바로 들어가 버린다)
    await event(runningId, { type: 'rooms_answer_done' });
    await event(runningId, text('결제 테스트와 빌드를 백그라운드로 돌려 뒀어요. 끝나면 이어서 알려 드릴게요.'));
    await event(runningId, { type: 'system', subtype: 'task_notification', task_id: 'bg-build', tool_use_id: 'x4', status: 'completed', description: '결제 모듈 빌드', summary: 'BUILD SUCCESS' });
    await event(runningId, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-test', task_type: 'local_bash', description: '결제 테스트 전체 실행', tool_use_id: 'x1' }] });
    await event(runningId, text('빌드는 끝났고 오류 없이 통과했어요. 테스트는 아직 돌고 있어요.'));
    // 할 일 목록(방 도구 plan): 진행 줄이 있는 마지막 답 블록에 놓여 진행 줄 위에 카드로 보인다
    await event(runningId, tool('pl1', 'mcp__rooms__plan', { items: [
      { content: '타임아웃 처리 위치 찾기', status: 'completed' },
      { content: '재시도 코드 확인', status: 'completed' },
      { content: '재시도 정책 초안 쓰기', status: 'in_progress' },
      { content: '테스트 결과 정리', status: 'pending' },
    ] }));
    await sleep(300);

    // 사이드바 배치: 고정 1개, 카테고리 2개(하나는 접힘), 분류 안 됨 1개
    const place = (r, pinned, categoryId, position) => handlers.placeRoom({ roomId: r.id, pinned, categoryId, position });
    const catWork = await handlers.createCategory({ name: '채용 플랫폼' });
    const catMine = await handlers.createCategory({ name: '개인' });
    await place(room, true, null, 1);
    await place(await handlers.createRoom({ name: 'insight 정리' }), false, catWork.id, 1);
    await place(await handlers.createRoom({ name: 'VOC 대응' }), false, catWork.id, 2);
    await place(await handlers.createRoom({ name: '개인 메모' }), false, catMine.id, 1);
    await handlers.updateCategory({ id: catMine.id, collapsed: true });
    await handlers.createRoom({ name: '테스트' });

    const room03 = { roomId, tab: 'shared' };
    const now = Date.now();
    emit('usage', {
      fiveHour: { utilization: 0.21, resetsAt: now + 3 * 3600 * 1000, status: 'allowed' },
      sevenDay: { utilization: 0.83, resetsAt: now + 2 * 24 * 3600 * 1000, status: 'allowed_warning' },
      updatedAt: now - 5 * 60 * 1000,
    });
    const lightDark = async (suffix) => {
      const dark = !!suffix;
      const sc = (name, view, opts, ui) => scene(`${name}${suffix}`, view, opts, ui, dark);
      await shoot(sc('02-rooms', 'rooms'));
      // 승인 대기 알림은 방 화면이 열린 뒤에 와야 보인다(방 화면이 열리는 동안 보낸다)
      const chat = shoot(sc('03-room-chat', 'room', room03));
      await sleep(300);
      await b.request(MSG.RUN_APPROVAL, { requestId: runningId, state: 'pending', toolName: 'Bash' });
      await chat;
      // Claude 답(모델 표시)과 바뀐 코드 카드가 보이게 diff 를 펼치고 스크롤
      await shoot(sc('03b-room-code', 'room', room03, { codeDiffOpen: true, scrollTo: 'codeCard' }));
      await shoot(sc('03c-room-people', 'room', room03, { codeDiffOpen: false, scrollTo: 'top' })); // 사람별 색이 보이는 맨 위
      emit('approval:ask', {
        id: 'capture', requestId: runningId, roomId, toolName: 'Write',
        input: { file_path: '/Users/hana/.baton/1/shared/outputs/재시도-정책.md', content: `# 재시도 정책 초안\n\n${'- 실패 시 지수 백오프로 최대 3회 재시도\n'.repeat(60)}` },
      });
      await shoot(sc('08-approval', 'room', room03));
      emit('approval:close', { requestId: runningId });
    };

    await lightDark('');
    const at = (tab, extra = {}) => ({ roomId, tab, ...extra });
    // 레포 카드 상태 점: payment-api 는 이 맥에서 고친 내용 있음, payment-web 은 정상(방 화면이 열린 뒤에 알림을 보낸다)
    const reposScene = async (name, dark = false) => {
      const shot = shoot(scene(name, 'room', at('repos'), {}, dark));
      for (let i = 0; i < 3; i++) { // 화면이 열리는 시점이 장면마다 달라 몇 번 나눠 보낸다(같은 값이라 겹쳐도 같다)
        await sleep(400);
        emit('rooms:event', { type: 'local.code', roomId, repoId: repo1.id, status: 'local_changes' });
      }
      await shot;
    };
    await reposScene('04-room-repos');
    await shoot(scene('05-shared-md', 'room', at('shared', { preview: 'outputs/정리.md' })));
    await shoot(scene('06-shared-html', 'room', at('shared', { preview: 'inputs/report.html' })));
    await shoot(scene('07-members', 'room', at('members')));
    // 답 글 고르기 메뉴, 오른쪽 칸 사이드 채팅
    await shoot(scene('11-pick-menu', 'room', at('repos', { pick: true }), { pickMenu: true }));
    await shoot(scene('12-side-chat', 'room', at('side'), { sideChat: true }));

    // 자동완성 팝업: / 로 명령·스킬, @ 로 멤버·파일
    await shoot(scene('09-autocomplete', 'room', at('repos'), { composer: '/' }));
    await shoot(scene('09b-autocomplete-mention', 'room', at('repos'), { composer: '@ti', pastedImage: true }));

    // 업데이트 띠(가짜 알림)
    emit('update', { count: 3, subjects: ['방 목록에 사용량 막대', '입력창 자동완성', '서버 자동 재시작'], serverMismatch: true });
    await shoot(scene('10-update', 'room', at('repos'), { composer: '', pastedImage: false }));
    emit('update', { count: 0, subjects: [], serverMismatch: false });

    // Claude 선택 창: 이 맥에서 도는 실행이 답을 기다리면 채팅 안 질문 카드로 고른다
    const qInput = { questions: [{
      question: '재시도 횟수는 어떻게 정할까요?', header: '재시도', multiSelect: false,
      options: [
        { label: '설정값으로 (Recommended)', description: '환경 변수 PAYMENT_RETRY 로 정하고 기본 2회' },
        { label: '코드에 고정', description: '3회로 고정하고 바꿀 때 배포' },
      ],
    }] };
    await event(runningId, tool('q1', 'AskUserQuestion', qInput));
    await sleep(300);
    emit('approval:ask', { id: 'capture-q', requestId: runningId, roomId, toolName: 'AskUserQuestion', toolUseId: 'q1', input: qInput });
    await shoot(scene('13-question', 'room', at('repos', { q: true })));
    emit('approval:close', { requestId: runningId });
    // 자동 확인(결과는 앱 stderr 의 CHECK 줄): 토스트·⌘\ 에 탭 유지, 큰 사진 첨부 때 멈춤, @ 멤버 후보 즉시
    await shoot(scene('14-checks', 'room', at('members', { checks: true }), { check: ['draft', 'tab', 'attach', 'mention'] }));

    await lightDark('-dark');
    await reposScene('04-room-repos-dark', true);
    await shoot(scene('07-members-dark', 'room', at('members'), {}, true));
    await shoot(scene('09-autocomplete-dark', 'room', at('members'), { composer: '/' }, true));
  }

  async function cleanup() {
    clearInterval(hb);
    clients.forEach((c) => c.close());
    await server.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  return { run, cleanup };
}

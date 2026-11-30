#!/usr/bin/env node
// 테스트용 가짜 claude: FAKE_STREAM 줄 출력, FAKE_STDERR, FAKE_EXIT, FAKE_RECORD,
// FAKE_SLEEP_MS(출력 전 대기), FAKE_TRANSCRIPT(대화 원본 쓰기), FAKE_SHARED_WRITE(shared 아래 파일 쓰기), FAKE_SHARED_BIG(shared 아래 9MB 파일),
// FAKE_ROOM_TOOL(JSON {name, input} — --mcp-config 의 다리(/tool)로 방 도구를 부른다. FAKE_AFTER_TOOL_MS 뒤에 그때 방 폴더에 repos 가 있는지와 결과를 FAKE_ROOM_TOOL_OUT 에 기록),
// FAKE_INJECT_WAIT(ms — stream-json 입력일 때 첫 result 전에 다음 줄을 이 시간까지 기다려 읽고 replay, 읽은 내용은 FAKE_INJECT_OUT 에 JSON 배열로 기록),
// FAKE_REPO_WRITE(첫 --add-dir 폴더 아래 파일 쓰기), FAKE_REPO_WRITE_SEQ(JSON [파일…] — 실행할 때마다 다음 파일을 쓴다, 횟수는 FAKE_SEQ_FILE 에 기록), FAKE_REPO_GIT(첫 --add-dir 폴더에서 git 실행, JSON [[인자…], …])
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// stream-json 입력(--input-format stream-json)이면 한 줄씩 읽는다: 첫 줄이 오면 진행하고(content 를 stdin 으로 기록),
// FAKE_INJECT_WAIT 가 있으면 첫 result 직전에 다음 줄 하나를 더 기다린다. 닫힐 때까지(EOF) 끝나지 않는다
const streamIn = process.argv.includes('--input-format');
const replay = process.argv.includes('--replay-user-messages');
let stdin = '';
let pendingLines = [];
let waiter = null;
let stdinEnded = false;
const jsonl = [];
const nextLine = () => new Promise((resolve) => {
  if (jsonl.length) return resolve(jsonl.shift());
  if (stdinEnded) return resolve(null);
  waiter = resolve;
});
process.stdin.setEncoding('utf8');
if (streamIn) {
  let buf = '';
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      jsonl.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
      if (waiter) { const w = waiter; waiter = null; w(jsonl.shift()); }
    }
  });
  process.stdin.on('end', () => { stdinEnded = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
  const first = await nextLine();
  stdin = first.message.content;
  pendingLines = [first];
} else {
  for await (const chunk of process.stdin) stdin += chunk;
}

if (process.env.FAKE_RECORD) {
  const argv = process.argv.slice(2);
  const mcpFile = argv[argv.indexOf('--mcp-config') + 1];
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
    argv, stdin, cwd: process.cwd(),
    extraFlag: process.env.EXTRA_FLAG ?? null,
    apiKey: process.env.ANTHROPIC_API_KEY ?? null,
    authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
    claudeMdEnv: process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD ?? null,
    mcp: mcpFile && fs.existsSync(mcpFile) ? JSON.parse(fs.readFileSync(mcpFile, 'utf8')) : null, // 실행 중에만 있는 설정
  }));
}
if (process.env.FAKE_SLEEP_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_SLEEP_MS)));
if (process.env.FAKE_ROOM_TOOL) {
  const argv = process.argv.slice(2);
  const { env } = JSON.parse(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.rooms;
  const res = await fetch(`http://127.0.0.1:${env.BATON_APPROVE_PORT}/tool`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-rooms-secret': env.BATON_APPROVE_SECRET }, body: process.env.FAKE_ROOM_TOOL,
  });
  const body = await res.json();
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AFTER_TOOL_MS ?? 0)));
  fs.writeFileSync(process.env.FAKE_ROOM_TOOL_OUT, JSON.stringify({ ...body, reposDirExists: fs.existsSync(path.join(process.cwd(), 'repos')) }));
}
if (process.env.FAKE_TRANSCRIPT && process.env.FAKE_STREAM) {
  const first = fs.readFileSync(process.env.FAKE_STREAM, 'utf8').split('\n').find((l) => l.includes('session_id'));
  const sid = JSON.parse(first).session_id;
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
  const dir = path.join(configDir, 'projects', fs.realpathSync(process.cwd()).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), process.env.FAKE_TRANSCRIPT);
}
if (process.env.FAKE_SHARED_WRITE) {
  const f = path.join(process.cwd(), 'shared', process.env.FAKE_SHARED_WRITE);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '결과물');
}
if (process.env.FAKE_SHARED_BIG) { // shared 아래에 9MB(RUN_FINISH 에 싣는 상한 8MB 초과) 파일
  const f = path.join(process.cwd(), 'shared', process.env.FAKE_SHARED_BIG);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.alloc(9 * 1024 * 1024, 7));
}
if (process.env.FAKE_REPO_WRITE) {
  const argv = process.argv.slice(2);
  const f = path.join(argv[argv.indexOf('--add-dir') + 1], process.env.FAKE_REPO_WRITE);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '고친 코드');
}
if (process.env.FAKE_REPO_WRITE_SEQ && process.argv.includes('--add-dir')) { // 작업 폴더가 없으면 쓰지 않는다(레포 밖에 파일이 새지 않게)
  const argv = process.argv.slice(2);
  const counter = process.env.FAKE_SEQ_FILE;
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  const f = path.join(argv[argv.indexOf('--add-dir') + 1], JSON.parse(process.env.FAKE_REPO_WRITE_SEQ)[n]);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `고친 코드 ${n}`);
}
if (process.env.FAKE_REPO_GIT) {
  const argv = process.argv.slice(2);
  const cwd = argv[argv.indexOf('--add-dir') + 1];
  for (const a of JSON.parse(process.env.FAKE_REPO_GIT)) execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' });
}
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
if (process.env.FAKE_STREAM) {
  const out = fs.readFileSync(process.env.FAKE_STREAM, 'utf8').split('\n').filter(Boolean);
  const isResult = (l) => { try { return JSON.parse(l).type === 'result'; } catch { return false; } };
  const emitReplay = (m) => { if (replay) process.stdout.write(`${JSON.stringify({ type: 'user', uuid: m.uuid, isReplay: true, message: m.message })}\n`); };
  for (const m of pendingLines) emitReplay(m);
  const injected = [];
  for (const line of out) {
    // 첫 result 직전: FAKE_INJECT_WAIT 면 다음 글을 기다려 읽고(replay) 기록한다
    if (streamIn && process.env.FAKE_INJECT_WAIT && isResult(line)) {
      let t;
      const m = await Promise.race([nextLine(), new Promise((r) => { t = setTimeout(() => r(null), Number(process.env.FAKE_INJECT_WAIT)); })]);
      clearTimeout(t);
      if (m) { injected.push(m.message.content); emitReplay(m); }
      if (process.env.FAKE_INJECT_OUT) fs.writeFileSync(process.env.FAKE_INJECT_OUT, JSON.stringify(injected));
    }
    process.stdout.write(`${line}\n`);
  }
  if (streamIn && out.some(isResult)) { // result 가 없는 스트림(충돌 등)은 바로 끝난다
    // result 뒤에도 stdin 이 닫힐 때까지 기다린다(러너가 닫아야 끝난다). 그사이 들어온 글은 새 차례로 처리해 result 를 한 번 더 낸다
    for (let m = await nextLine(); m; m = await nextLine()) {
      injected.push(m.message.content);
      emitReplay(m);
      process.stdout.write(`${out.at(-1)}\n`);
      if (process.env.FAKE_INJECT_OUT) fs.writeFileSync(process.env.FAKE_INJECT_OUT, JSON.stringify(injected));
    }
  }
}
if (streamIn) process.stdin.destroy(); // 열려 있는 입력이 프로세스를 붙잡지 않게
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);

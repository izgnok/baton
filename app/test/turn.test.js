import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MSG } from '@baton/shared/protocol.js';
import { runTurn, slimEvent } from '../main/runner/turn.js';
import { createSharedSync } from '../main/sharedSync.js';
import { roomDirOf, transcriptPath } from '../main/runner/sync.js';
import { buildPrompt } from '../main/runner/prompt.js';
import { worktreePath, ensureWorktree } from '../main/runner/worktree.js';
import { uploadRepoCode } from '../main/runner/codeSync.js';
import { ROOM_READ_TOOLS } from '../main/runner/approve.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FAKE = path.join(fx, 'fake-claude.mjs');
const SID = '11111111-2222-3333-4444-555555555555';
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim();

const sha = (x) => createHash('sha256').update(x).digest('hex');
const tmps = [];
after(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
fs.chmodSync(FAKE, 0o755);

let tmp;
let repo;
let parts; // 가짜 서버의 조각 체인
let store;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-turn-'));
  tmps.push(tmp);
  process.env.BATON_HOME = path.join(tmp, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
  const bare = path.join(tmp, 'r.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'a.txt'), 'a');
  g(seed, 'add', '.');
  g(seed, 'commit', '-q', '-m', 'init');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(seed, 'remote', 'add', 'origin', bare);
  g(seed, 'push', '-q', 'origin', 'main');
  const local = path.join(tmp, 'local');
  g(tmp, 'clone', '-q', bare, local);
  g(local, 'config', 'user.name', 't');
  g(local, 'config', 'user.email', 't@t');
  g(seed, 'branch', 'feature/ABC-9');
  g(seed, 'push', '-q', 'origin', 'feature/ABC-9');
  repo = { id: 1, name: 'r', remoteUrl: bare, branch: 'feature/ABC-9', local, bare, wt: worktreePath(5, { id: 1, name: 'r' }) };
  parts = [];
  store = path.join(tmp, 'store');
  fs.mkdirSync(store);
});

// 가짜 서버 클라이언트와 http, 입력 묶음
// 가짜 원본 받기: text 를 file 에 쓴다
const writeTranscript = (text) => async (_roomId, file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
};

function setup({ finishError, finishReply, heartbeat } = {}) {
  const calls = [];
  const client = {
    request: async (type, payload) => {
      calls.push({ type, payload });
      if (type === MSG.RUN_FINISH) {
        if (finishError) throw new Error(finishError);
        return finishReply ?? { newVersion: 1 };
      }
      if (type === MSG.RUN_HEARTBEAT) return heartbeat?.() ?? null;
      return null;
    },
  };
  const http = {
    downloadTranscript: async () => false,
    getManifest: async () => [],
    downloadShared: async () => {},
    // 대화 원본은 RUN_FINISH 에 싣지 않고 파일로 올린다: 올린 내용을 transcripts 에 남기고 uploadId 를 돌려준다
    uploadTranscript: async (roomId, requestId, file) => {
      if (http.transcriptError) throw new Error(http.transcriptError);
      transcripts.push({ roomId, requestId, text: fs.readFileSync(file, 'utf8') });
      return { uploadId: `tr-${transcripts.length}` };
    },
    // 큰 Claude 결과 파일: 올린 순서를 calls 에 남긴다
    uploadShared: async (roomId, p, file, baseSha, opts) => {
      if (http.uploadError) throw new Error(http.uploadError);
      calls.push({ type: 'UPLOAD_SHARED', roomId, path: p, size: fs.statSync(file).size, baseSha, opts });
      return { applied: true, conflict: false };
    },
    // 가짜 서버: 조각 체인은 parts 에 쌓는다(codeStates 를 서버가 받은 것처럼 apply 로 반영)
    listCodeParts: async () => parts.map(({ file, ...p }) => p),
    downloadCodePart: async (room, repoId, n, file) => fs.copyFileSync(parts[n - 1].file, file),
    uploadBundle: async (room, requestId, file) => {
      if (http.bundleError) throw new Error(http.bundleError);
      const id = String(uploads.size + 1).padStart(16, '0');
      const kept = path.join(store, id);
      fs.copyFileSync(file, kept);
      uploads.set(id, kept);
      return { uploadId: id, size: fs.statSync(file).size };
    },
  };
  const uploads = new Map();
  const transcripts = [];
  const runStart = {
    requestId: 42, roomId: 5, sessionId: null, transcriptVersion: 3, requesterName: 'A', body: '해줘',
    chatsSince: [{ name: 'B', body: '안녕' }],
  };
  const roomState = { repos: [{ id: repo.id, name: repo.name, remoteUrl: repo.remoteUrl, baseBranch: repo.branch, workBranch: '', code: null }] };
  const closed = [];
  const applied = [];
  return {
    calls, client, http, runStart, roomState, closed, applied, uploads, transcripts,
    lastApplied: {},
    onCodeApplied: (repoId, snapshot) => applied.push([repoId, snapshot]),
    roomRepoPaths: { [repo.id]: repo.local },
    askUser: async () => 'allow',
    closeApproval: (id) => closed.push(id),
    claudeBin: FAKE,
  };
}

async function run(args, env = {}) {
  const record = path.join(tmp, 'record.json');
  const set = { FAKE_STREAM: path.join(fx, 'stream-ok.jsonl'), FAKE_RECORD: record, ...env };
  Object.assign(process.env, set);
  try {
    const p = runTurn(args);
    return { promise: p, record, done: async () => ({ result: await p, rec: fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) : null }) };
  } finally {
    // 환경 변수는 spawn 시점에 읽히므로 완료 뒤 정리한다
    run.cleanup = () => Object.keys(set).forEach((k) => delete process.env[k]);
  }
}
async function runDone(args, env) {
  const r = await run(args, env);
  try { return await r.done(); } finally { run.cleanup(); }
}
const argAfter = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('정상: 신호 → 이벤트(system 제외) → finish, 올리는 값과 인자 확인', async () => {
  const a = setup();
  const index = '- 메모 한 줄'; // 서버에서 내려받은 방 메모리 목차
  a.http.getManifest = async () => [{ path: 'memory/INDEX.md', sha256: sha(index) }];
  a.http.downloadShared = async (_r, _p, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, index); };
  const { result, rec } = await runDone(a, { FAKE_TRANSCRIPT: '{"t":1}\n', FAKE_SHARED_WRITE: 'outputs/r.md' });
  assert.deepEqual(result, { ok: true });

  const types = a.calls.map((c) => c.type);
  assert.equal(types[0], MSG.RUN_HEARTBEAT);
  assert.equal(types.at(-1), MSG.RUN_FINISH);
  const events = a.calls.filter((c) => c.type === MSG.RUN_EVENT);
  assert.deepEqual(events.map((c) => c.payload.event.type), ['assistant', 'result']); // 바뀐 코드가 없으면 rooms_code_changes 도 없다
  assert.equal(types.includes(MSG.RUN_FAIL), false);

  const fin = a.calls.at(-1).payload;
  assert.equal('transcript' in fin, false); // 대화 원본은 RUN_FINISH 에 싣지 않는다
  assert.deepEqual(a.transcripts, [{ roomId: 5, requestId: 42, text: '{"t":1}\n' }]);
  assert.equal(fin.transcriptUploadId, 'tr-1');
  assert.equal(fin.transcriptVersion, 3);
  assert.equal(fin.sessionId, SID);
  assert.equal(fin.requestId, 42);
  assert.deepEqual(fin.sharedChanges.map((c) => c.path), ['outputs/r.md']);
  assert.deepEqual([fin.codeStates, fin.promotedRepoIds], [[], []]); // 코드가 안 바뀌었으면 올릴 것도 승격도 없다
  assert.equal('branchChanges' in fin, false);
  assert.deepEqual(a.applied, [[1, null]]);

  const roomDir = roomDirOf(5);
  assert.equal(rec.stdin, buildPrompt(a.runStart));
  assert.equal(rec.stdin, '[요청 - A]\n해줘'); // 사람끼리 채팅(chatsSince)은 넘기지 않는다
  assert.equal(rec.claudeMdEnv, '1');
  assert.equal(argAfter(rec.argv, '--permission-mode'), 'auto'); // 고르지 않으면 auto
  assert.equal(argAfter(rec.argv, '--permission-prompt-tool'), 'mcp__rooms__approve');
  assert.ok(argAfter(rec.argv, '--mcp-config').endsWith('mcp.json'));
  assert.equal(argAfter(rec.argv, '--add-dir'), repo.wt);
  const sys = argAfter(rec.argv, '--append-system-prompt');
  // 안내문에는 PC 마다 다른 절대 경로를 넣지 않는다(다음 사람 PC 에서 헷갈리지 않게)
  assert.ok(!sys.includes(roomDir) && sys.includes('./shared/memory') && sys.includes('- 메모 한 줄'));
  assert.ok(!sys.includes(repo.wt));
  // 레포 이름·기준 브랜치·사본(상대 경로)·push 명령
  assert.ok(sys.includes('- r · 기준 feature/ABC-9 / 사본 ./repos/1-r'));
  assert.ok(sys.includes('git -C ./repos/1-r push -u origin HEAD:refs/heads/feature/ABC-9'));
  assert.ok(sys.includes('A 님의 PC'));
  assert.ok(sys.includes('mcp__rooms__git_read') && !sys.includes('자동으로'));
  assert.equal(rec.argv.includes('--resume'), false);
  assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(roomDir));

  assert.deepEqual(a.closed, [42]);
  assert.equal(fs.existsSync(path.dirname(argAfter(rec.argv, '--mcp-config'))), false);
});

test('8MB 넘는 Claude 결과 파일은 RUN_FINISH 전에 흘려 올리고 sharedChanges 에서는 뺀다', async () => {
  const a = setup();
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: '{"t":1}\n', FAKE_SHARED_WRITE: 'outputs/small.md', FAKE_SHARED_BIG: 'outputs/big.bin' });
  assert.deepEqual(result, { ok: true });
  const up = a.calls.findIndex((c) => c.type === 'UPLOAD_SHARED');
  const fin = a.calls.findIndex((c) => c.type === MSG.RUN_FINISH);
  assert.ok(up >= 0 && up < fin, '큰 파일이 먼저 올라간다');
  assert.deepEqual(a.calls[up], { type: 'UPLOAD_SHARED', roomId: 5, path: 'outputs/big.bin', size: 9 * 1024 * 1024, baseSha: null, opts: { force: true } });
  assert.deepEqual(a.calls[fin].payload.sharedChanges.map((c) => c.path), ['outputs/small.md']);
  assert.equal(a.calls.filter((c) => c.type === 'UPLOAD_SHARED').length, 1);
});

test('큰 결과 파일 올리기가 실패하면 RUN_FINISH 없이 RUN_FAIL', async () => {
  const a = setup();
  a.http.uploadError = 'SERVER_UNREACHABLE';
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: '{"t":1}\n', FAKE_SHARED_BIG: 'outputs/big.bin' });
  assert.deepEqual(result, { ok: false, error: 'SERVER_UNREACHABLE' });
  assert.equal(a.calls.some((c) => c.type === MSG.RUN_FINISH), false);
  assert.deepEqual(a.calls.at(-1), { type: MSG.RUN_FAIL, payload: { requestId: 42, reason: 'SERVER_UNREACHABLE' } });
});

test('runStart.fork 면 원래 세션 원본을 새 방 폴더에 받고 --resume <원래 id> --fork-session 으로 실행, 끝나면 새 세션 id 를 올린다', async () => {
  const a = setup();
  const OLD = 'aaaaaaaa-2222-3333-4444-555555555555';
  a.runStart = { ...a.runStart, sessionId: OLD, fork: true };
  a.http.downloadTranscript = writeTranscript('{"t":"원래 대화"}\n');
  const { result, rec } = await runDone(a, { FAKE_TRANSCRIPT: '{"t":"갈라진 대화"}\n' });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(rec.argv.slice(rec.argv.indexOf('--resume'), rec.argv.indexOf('--resume') + 3), ['--resume', OLD, '--fork-session']);
  assert.equal(fs.readFileSync(transcriptPath({ cwd: roomDirOf(5), sessionId: OLD }), 'utf8'), '{"t":"원래 대화"}\n');
  const fin = a.calls.at(-1).payload;
  assert.deepEqual([fin.sessionId, fin.transcriptUploadId, a.transcripts[0].text], [SID, 'tr-1', '{"t":"갈라진 대화"}\n']);
});

test('fork 가 아니면 --fork-session 이 없다', async () => {
  const a = setup();
  a.runStart = { ...a.runStart, sessionId: 'aaaaaaaa-2222-3333-4444-555555555555', fork: false };
  a.http.downloadTranscript = writeTranscript('{}\n');
  const { rec } = await runDone(a, { FAKE_TRANSCRIPT: '{}\n' });
  assert.equal(rec.argv.includes('--fork-session'), false);
});

test('목차가 없으면 "(아직 없음)"', async () => {
  const a = setup();
  const { rec } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.ok(argAfter(rec.argv, '--append-system-prompt').endsWith('(아직 없음)'));
});

test('원격에 없는 방 브랜치면 신호 뒤 RUN_FAIL 만 보내고 claude 는 실행되지 않는다', async () => {
  const a = setup();
  a.roomState.repos[0].baseBranch = 'nope';
  const { result, rec } = await runDone(a);
  assert.deepEqual(result, { ok: false, error: 'BRANCH_NOT_ON_REMOTE' });
  assert.deepEqual(a.calls, [
    { type: MSG.RUN_HEARTBEAT, payload: { requestId: 42 } },
    { type: MSG.RUN_FAIL, payload: { requestId: 42, reason: 'BRANCH_NOT_ON_REMOTE' } },
  ]);
  assert.equal(rec, null);
  assert.deepEqual(a.closed, [42]);
});

test('원본 폴더가 다른 브랜치여도 실행된다', async () => {
  const a = setup();
  g(repo.local, 'checkout', '-q', '-b', 'other');
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(result, { ok: true });
});

const changesOf = (x) => x.calls.filter((c) => c.type === MSG.RUN_EVENT && c.payload.event.type === 'rooms_code_changes');

test('claude 가 작업 폴더를 고치면 rooms_code_changes 를 finish 바로 앞에 한 번 보내고, push 하지 않는다', async () => {
  const a = setup();
  const before = g(repo.bare, 'rev-parse', 'feature/ABC-9');
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'src/new.txt' });
  assert.deepEqual(result, { ok: true });
  const types = a.calls.map((c) => c.type);
  assert.equal(types.at(-1), MSG.RUN_FINISH);
  const ev = changesOf(a);
  assert.equal(ev.length, 1);
  assert.equal(types.indexOf(MSG.RUN_EVENT, types.length - 2), types.length - 2); // finish 바로 앞
  assert.deepEqual(ev[0].payload.event.results, [{
    repoId: 1, name: 'r', branch: 'feature/ABC-9',
    files: [{ status: '??', path: 'src/new.txt' }], diff: '', truncated: false, ahead: 0,
  }]);
  // 커밋도 push 도 하지 않는다(원격 그대로, 작업 폴더에는 파일만 남는다)
  assert.equal(g(repo.bare, 'rev-parse', 'feature/ABC-9'), before);
  assert.equal(g(repo.wt, 'status', '--porcelain', '-uall'), '?? src/new.txt');
  // 내 원본 폴더에는 아무것도 쓰지 않는다
  assert.equal(g(repo.local, 'status', '--porcelain'), '');
  assert.equal(g(repo.local, 'branch', '--show-current'), 'main');
});

test('기존 파일을 고치면 diff 가 들어간다. 고친 게 없으면 이벤트를 보내지 않는다', async () => {
  const a = setup();
  const r1 = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.equal(r1.result.ok, true);
  assert.equal(changesOf(a).length, 0);

  const b = setup();
  const r2 = await runDone(b, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'a.txt' });
  assert.equal(r2.result.ok, true);
  const [res] = changesOf(b)[0].payload.event.results;
  assert.deepEqual(res.files, [{ status: 'M', path: 'a.txt' }]);
  assert.ok(res.diff.includes('+고친 코드'));
});

test('이전에 커밋만 해 두고 push 안 한 변경(ahead)도 알린다', async () => {
  const a = setup();
  await ensureWorktree({ sourcePath: repo.local, worktreePath: repo.wt, branch: repo.branch });
  fs.writeFileSync(path.join(repo.wt, 'left.txt'), 'l');
  g(repo.wt, 'add', '-A');
  g(repo.wt, 'commit', '-qm', 'left over');
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.equal(result.ok, true);
  const [res] = changesOf(a)[0].payload.event.results;
  assert.deepEqual([res.files, res.ahead], [[], 1]);
});

test('안내문·allowedTools·addDirs·env: 함께 읽는 폴더와 내 PC 레포를 읽기 전용으로 연다', async () => {
  const a = setup();
  const notes = path.join(tmp, 'notes'); // 함께 읽는 폴더(레포 아님)
  fs.mkdirSync(notes);
  const idxRepo = path.join(tmp, 'idx-repo'); // 내 PC 레포 목록의 레포
  g(tmp, 'clone', '-q', repo.bare, idxRepo);
  a.readDirs = [notes, path.join(tmp, 'gone')]; // 없어진 폴더는 뺀다
  a.repoIndex = [{ path: idxRepo, name: 'idx-repo', remoteUrl: repo.bare }];
  const { result, rec } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.equal(result.ok, true);

  assert.deepEqual(rec.argv.filter((x, i) => rec.argv[i - 1] === '--add-dir'), [repo.wt, notes]);
  assert.equal(rec.claudeMdEnv, '1');
  const tools = rec.argv.slice(rec.argv.indexOf('--allowedTools') + 1);
  const rules = (p) => ['Read', 'Glob', 'Grep'].map((t) => `${t}(//${p.slice(1)}/**)`);
  assert.deepEqual(tools, ['mcp__rooms__git_read', ...ROOM_READ_TOOLS, ...rules(idxRepo), ...rules(notes)]);
  const read1 = tools[1 + ROOM_READ_TOOLS.length];
  assert.ok(read1.startsWith('Read(//') && !read1.startsWith('Read(///'));

  const sys = argAfter(rec.argv, '--append-system-prompt');
  assert.ok(sys.includes(`- notes: ${notes}`) && sys.includes(`- idx-repo: ${idxRepo}`));
  assert.ok(sys.includes('이 PC 기준') && sys.includes('원본 폴더에서 checkout·switch 금지') && !sys.includes('gone'));

  // 승인 다리의 git_read 허용 저장소: 내 PC 레포, 방 작업 폴더, 원본. git 레포가 아닌 함께 읽는 폴더는 빠진다
  const readRepos = JSON.parse(rec.mcp.mcpServers.rooms.env.BATON_READ_REPOS);
  assert.deepEqual(readRepos.sort(), [idxRepo, repo.wt, repo.local].sort());
});

test('claude 가 비정상 종료하면 RUN_FAIL, finish 는 보내지 않는다', async () => {
  const a = setup();
  const { result } = await runDone(a, { FAKE_STREAM: path.join(fx, 'stream-crash.jsonl'), FAKE_EXIT: '1' });
  assert.deepEqual(result, { ok: false, error: 'CLAUDE_EXIT_1' });
  const types = a.calls.map((c) => c.type);
  assert.equal(types.includes(MSG.RUN_FINISH), false);
  assert.deepEqual(a.calls.at(-1), { type: MSG.RUN_FAIL, payload: { requestId: 42, reason: 'CLAUDE_EXIT_1' } });
});

test('claude 가 실패하면 작업 폴더를 고쳤어도 변경 알림을 보내지 않는다', async () => {
  const a = setup();
  const before = g(repo.bare, 'rev-parse', 'feature/ABC-9');
  const { result } = await runDone(a, { FAKE_STREAM: path.join(fx, 'stream-crash.jsonl'), FAKE_EXIT: '1', FAKE_REPO_WRITE: 'x.txt' });
  assert.equal(result.ok, false);
  assert.equal(g(repo.bare, 'rev-parse', 'feature/ABC-9'), before);
  assert.equal(a.calls.some((c) => c.payload?.event?.type === 'rooms_code_changes'), false);
});

test('RUN_FINISH 가 오류로 돌아오면 사유와 함께 RUN_FAIL 을 보낸다(요청이 running 으로 남지 않게)', async () => {
  const a = setup({ finishError: 'VERSION_MISMATCH' });
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(result, { ok: false, error: 'VERSION_MISMATCH' });
  assert.deepEqual(a.applied, []); // 서버가 받지 못했으니 맞춰 둔 상태를 기록하지 않는다
  assert.deepEqual(a.calls.at(-1), { type: MSG.RUN_FAIL, payload: { requestId: 42, reason: 'VERSION_MISMATCH' } });
  assert.deepEqual(a.closed, [42]);
});

test('대화 원본을 못 찾으면 TRANSCRIPT_NOT_FOUND 로 RUN_FAIL', async () => {
  const a = setup();
  const { result } = await runDone(a); // FAKE_TRANSCRIPT 없음
  assert.deepEqual(result, { ok: false, error: 'TRANSCRIPT_NOT_FOUND' });
  assert.equal(a.calls.at(-1).type, MSG.RUN_FAIL);
});

test('실행 중 roomState 가 바뀌어도 시작 때 값으로 끝난다', async () => {
  const a = setup();
  const r = await run(a, { FAKE_TRANSCRIPT: 'x', FAKE_SLEEP_MS: '60' });
  a.roomState.repos[0].baseBranch = 'zzz';
  a.roomState.repos.push({ id: 2, name: 'x', remoteUrl: 'u', baseBranch: 'b', workBranch: '', code: null });
  a.roomRepoPaths[1] = '/nope';
  try {
    const { result, rec } = await r.done();
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(rec.argv.filter((x, i) => rec.argv[i - 1] === '--add-dir'), [repo.wt]);
  } finally { run.cleanup(); }
});

test('heartbeatMs 마다 신호를 보낸다', async () => {
  const a = setup();
  a.heartbeatMs = 20;
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_SLEEP_MS: '200' });
  assert.equal(result.ok, true);
  const beats = a.calls.filter((c) => c.type === MSG.RUN_HEARTBEAT).length;
  assert.ok(beats >= 2, `beats=${beats}`);
  const after = a.calls.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(a.calls.length, after); // 끝난 뒤에는 신호가 없다
});

test('중단 신호(abort)면 CLAUDE_KILLED 로 RUN_FAIL, 변경 알림·finish 는 보내지 않는다', async () => {
  const a = setup();
  const ac = new AbortController();
  a.signal = ac.signal;
  const r = await run(a, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'k.txt', FAKE_SLEEP_MS: '2000' });
  for (let i = 0; i < 100 && !fs.existsSync(r.record); i++) await new Promise((x) => setTimeout(x, 50)); // claude 가 뜰 때까지
  ac.abort();
  try {
    const { result } = await r.done();
    assert.deepEqual(result, { ok: false, error: 'CLAUDE_KILLED' });
    assert.equal(a.calls.at(-1).type, MSG.RUN_FAIL);
    assert.equal(a.calls.some((c) => c.type === MSG.RUN_FINISH), false);
    assert.equal(changesOf(a).length, 0);
  } finally { run.cleanup(); }
});

test('rate_limit_event 는 서버로 보내지 않고 onRateLimit 으로 넘긴다. model·effort 는 claude 인자로', async () => {
  const a = setup();
  const got = [];
  a.onRateLimit = (ev) => got.push(ev);
  a.model = 'sonnet';
  a.effort = 'low';
  const { result, rec } = await runDone(a, { FAKE_STREAM: path.join(fx, 'stream-ratelimit.jsonl'), FAKE_TRANSCRIPT: 'x' });
  assert.equal(result.ok, true);
  assert.equal(got.length, 1);
  assert.equal(got[0].rate_limit_info.unifiedWindows.five_hour.utilization, 0.21);
  const sent = a.calls.filter((c) => c.type === MSG.RUN_EVENT).map((c) => c.payload.event.type);
  assert.deepEqual(sent, ['assistant', 'result']);
  assert.equal(argAfter(rec.argv, '--model'), 'sonnet');
  assert.equal(argAfter(rec.argv, '--effort'), 'low');
});

test('onRateLimit 이 던져도 실행은 끝까지 간다', async () => {
  const a = setup();
  a.onRateLimit = () => { throw new Error('저장 실패'); };
  const { result } = await runDone(a, { FAKE_STREAM: path.join(fx, 'stream-ratelimit.jsonl'), FAKE_TRANSCRIPT: 'x' });
  assert.equal(result.ok, true);
});

// ---- 공유 사본: 실행 전 맞추기, 실행 뒤 바뀐 것만 올리기, 승격 ----

const finishOf = (x) => x.calls.find((c) => c.type === MSG.RUN_FINISH).payload;
const eventsOf = (x, type) => x.calls.filter((c) => c.type === MSG.RUN_EVENT && c.payload.event.type === type);
const gitEnv = (...cmds) => ({ FAKE_TRANSCRIPT: 'x', FAKE_REPO_GIT: JSON.stringify(cmds) });
// 가짜 서버가 코드 상태를 받은 것처럼 반영한다
function applyEntry(a, e) {
  if (e.snapshot === null) parts = [];
  else {
    if (e.prevSnapshot === null) parts = [];
    parts.push({ seq: parts.length + 1, prevSnapshot: e.prevSnapshot, snapshot: e.snapshot, baseCommit: e.baseCommit, size: 1, file: a.uploads.get(e.uploadId) });
  }
  a.roomState.repos[0].code = parts.length ? { snapshot: parts.at(-1).snapshot, parts: parts.length } : null;
}
// 다른 사람이 원격 방 브랜치에 커밋을 올린다
function otherPush(file, text) {
  const o = path.join(tmp, `other-${file}`);
  g(tmp, 'clone', '-q', '-b', 'feature/ABC-9', repo.bare, o);
  fs.writeFileSync(path.join(o, file), text);
  g(o, 'add', '.');
  g(o, 'commit', '-q', '-m', `other ${file}`);
  g(o, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/ABC-9');
  return g(repo.bare, 'rev-parse', 'feature/ABC-9');
}

test('고친 것은 codeStates 로 올린다(기준 브랜치, 처음이라 prevSnapshot null). 원본 이름표·onCodeApplied 도 기록, branchChanges 는 없다', async () => {
  const a = setup();
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'src/new.txt' });
  assert.deepEqual(result, { ok: true });
  const fin = finishOf(a);
  assert.equal(fin.codeStates.length, 1);
  const e = fin.codeStates[0];
  assert.deepEqual([e.repoId, e.baseBranch, e.baseCommit, e.prevSnapshot], [1, 'feature/ABC-9', g(repo.bare, 'rev-parse', 'feature/ABC-9'), null]);
  assert.match(e.snapshot, /^[0-9a-f]{40}$/);
  assert.match(e.uploadId, /^[0-9a-f]{16}$/);
  assert.deepEqual(fin.promotedRepoIds, []);
  assert.deepEqual(a.applied, [[1, e.snapshot]]);
  assert.equal(g(repo.local, 'rev-parse', 'refs/rooms/5/1'), e.snapshot);
  assert.equal(a.calls.some((c) => /^rooms_branch/.test(c.payload?.event?.type ?? '')), false);
});

test('서버에 조각이 있으면 실행 전에 사본을 그 상태로 맞추고, 실행이 올리는 것은 그 위의 증분이다', async () => {
  const a = setup();
  // 다른 맥(별도 원본·사본)이 먼저 올린다
  const src2 = path.join(tmp, 'src2');
  g(tmp, 'clone', '-q', repo.bare, src2);
  const wt2 = path.join(tmp, 'wt2');
  await ensureWorktree({ sourcePath: src2, worktreePath: wt2, branch: 'feature/ABC-9' });
  fs.writeFileSync(path.join(wt2, 'from-other.txt'), 'o');
  const up = await uploadRepoCode({ http: a.http, roomId: 5, requestId: 1, repo: { id: 1, baseBranch: 'feature/ABC-9' }, worktree: wt2, prev: null, parts: 0, tmpDir: path.join(tmp, 'up') });
  applyEntry(a, up.entry);

  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'mine.txt' });
  assert.deepEqual(result, { ok: true });
  assert.equal(fs.readFileSync(path.join(repo.wt, 'from-other.txt'), 'utf8'), 'o'); // 실행 전에 맞춰졌다
  assert.equal(fs.readFileSync(path.join(repo.wt, 'mine.txt'), 'utf8'), '고친 코드');
  const [e] = finishOf(a).codeStates;
  assert.equal(e.prevSnapshot, up.entry.snapshot);
  assert.deepEqual(a.applied, [[1, e.snapshot]]);
  // 이미 맞춰 둔 사본이 바뀐 게 없으면 올리지 않고 그 스냅샷을 그대로 기록한다
  const b = setup();
  b.roomState.repos[0].code = { snapshot: e.snapshot, parts: 1 };
  parts = [{ seq: 1, prevSnapshot: null, snapshot: e.snapshot, baseCommit: e.baseCommit, size: 1, file: a.uploads.get(up.entry.uploadId) }];
  b.lastApplied = { 1: e.snapshot };
  await runDone(b, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(finishOf(b).codeStates, []);
  assert.deepEqual(b.applied, [[1, e.snapshot]]);
});

test('기준 브랜치와 충돌하면 CODE_CONFLICT 로 실행하지 않는다', async () => {
  const a = setup();
  await ensureWorktree({ sourcePath: repo.local, worktreePath: repo.wt, branch: repo.branch });
  fs.writeFileSync(path.join(repo.wt, 'a.txt'), 'mine');
  otherPush('a.txt', 'theirs');
  const { result, rec } = await runDone(a);
  assert.deepEqual(result, { ok: false, error: 'CODE_CONFLICT' });
  assert.equal(rec, null);
  assert.deepEqual(a.calls.at(-1), { type: MSG.RUN_FAIL, payload: { requestId: 42, reason: 'CODE_CONFLICT' } });
  assert.deepEqual(a.applied, []);
  assert.equal(fs.readFileSync(path.join(repo.wt, 'a.txt'), 'utf8'), 'mine'); // 사본은 그대로
});

test('작업 브랜치가 원격에 생겼으면(push) 승격: promotedRepoIds, 남은 게 없으면 올리지 않고 기록은 null', async () => {
  const a = setup();
  a.roomState.repos[0].workBranch = 'feature/new';
  const { result } = await runDone(a, { ...gitEnv(['add', '-A'], ['commit', '-qm', 'p'], ['push', '-q', 'origin', 'HEAD:refs/heads/feature/new']), FAKE_REPO_WRITE: 'p.txt' });
  assert.deepEqual(result, { ok: true });
  const fin = finishOf(a);
  assert.deepEqual([fin.promotedRepoIds, fin.codeStates], [[1], []]);
  assert.deepEqual(a.applied, [[1, null]]);
  assert.equal(eventsOf(a, 'rooms_code_changes').length, 0); // push 한 그대로라 바뀐 코드 카드도 없다
});

test('승격 뒤에도 사본에 남은 변경이 있으면 작업 브랜치를 기준으로 올린다. 원격에 없으면 승격하지 않는다', async () => {
  const a = setup();
  a.roomState.repos[0].workBranch = 'feature/new';
  await runDone(a, { ...gitEnv(['add', '-A'], ['commit', '-qm', 'p'], ['push', '-q', 'origin', 'HEAD:refs/heads/feature/new'], ['mv', 'a.txt', 'a2.txt']), FAKE_REPO_WRITE: 'p.txt' });
  const fin = finishOf(a);
  assert.deepEqual(fin.promotedRepoIds, [1]);
  assert.equal(fin.codeStates.length, 1);
  assert.deepEqual([fin.codeStates[0].baseBranch, fin.codeStates[0].prevSnapshot, fin.codeStates[0].baseCommit], ['feature/new', null, g(repo.bare, 'rev-parse', 'feature/new')]);
  const [card] = eventsOf(a, 'rooms_code_changes')[0].payload.event.results;
  assert.equal(card.branch, 'feature/new'); // 바뀐 코드 카드도 작업 브랜치 기준

  const b = setup();
  b.roomState.repos[0].workBranch = 'feature/not-pushed';
  await runDone(b, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'q.txt' });
  const fb = finishOf(b);
  assert.deepEqual([fb.promotedRepoIds, fb.codeStates[0].baseBranch], [[], 'feature/ABC-9']);
});

test('변경이 너무 커서 올리지 못하면 rooms_code_too_big 로 알리고, 실행은 성공한다', async () => {
  const a = setup();
  a.http.bundleError = 'BUNDLE_TOO_BIG';
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'big.txt' });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(eventsOf(a, 'rooms_code_too_big').map((c) => c.payload.event.repos), [['r']]);
  assert.deepEqual([finishOf(a).codeStates, a.applied], [[], [[1, null]]]);
  const types = a.calls.map((c) => c.type);
  assert.equal(types.at(-1), MSG.RUN_FINISH);
});

test('내 PC 에 원본이 없는 레포는 ensureSource 로 받아 오고, 못 받으면 CLONE_FAILED', async () => {
  const a = setup();
  a.roomRepoPaths = {};
  const asked = [];
  a.ensureSource = async (r) => { asked.push(r.id); return repo.local; };
  assert.equal((await runDone(a, { FAKE_TRANSCRIPT: 'x' })).result.ok, true);
  assert.deepEqual(asked, [1]);

  const b = setup();
  b.roomRepoPaths = {};
  b.ensureSource = async () => { throw new Error('DEST_EXISTS'); };
  assert.deepEqual((await runDone(b)).result, { ok: false, error: 'CLONE_FAILED' });
  const c = setup();
  c.roomRepoPaths = {};
  assert.deepEqual((await runDone(c)).result, { ok: false, error: 'PREFLIGHT:MISSING' }); // ensureSource 가 없으면 지금처럼
});

test('Claude Code 가 오래돼 모델을 못 쓴다는 오류면 onClaudeOutdated 를 부른다', async () => {
  const s = setup();
  let outdated = 0;
  await runDone({ ...s, onClaudeOutdated: () => { outdated++; } }, { FAKE_STREAM: path.join(fx, 'stream-outdated.jsonl') });
  assert.equal(outdated, 1);
  const s2 = setup();
  let other = 0;
  await runDone({ ...s2, onClaudeOutdated: () => { other++; } }, { FAKE_STREAM: path.join(fx, 'stream-error.jsonl') });
  assert.equal(other, 0);
});

test('권한 모드는 넘긴 값이 그대로 --permission-mode 로 들어간다', async () => {
  const a = setup();
  const { rec } = await runDone({ ...a, permissionMode: 'plan' });
  assert.equal(argAfter(rec.argv, '--permission-mode'), 'plan');
});

test('백그라운드 작업 알림 4종만 서버로 보낸다(다른 system 이벤트는 거른다)', async () => {
  const a = setup();
  await runDone(a, { FAKE_STREAM: path.join(fx, 'stream-background.jsonl') });
  const events = a.calls.filter((c) => c.type === MSG.RUN_EVENT).map((c) => c.payload.event);
  assert.deepEqual(events.filter((e) => e.type === 'system').map((e) => e.subtype),
    ['background_tasks_changed', 'task_started', 'task_updated', 'task_notification', 'background_tasks_changed']);
});

test('beforeClaude 는 claude 실행 직전에 불리고, 던지면 실행 없이 실패한다', async () => {
  const a = setup();
  const order = [];
  const ok = await runDone({ ...a, beforeClaude: () => { order.push(fs.existsSync(path.join(tmp, 'record.json')) ? 'after' : 'before'); } }, { FAKE_TRANSCRIPT: '{"t":1}\n' });
  assert.deepEqual([order, ok.result], [['before'], { ok: true }]);

  fs.rmSync(path.join(tmp, 'record.json'));
  const b = setup();
  const r = await run({ ...b, beforeClaude: () => { throw new Error('MCP_CONFIG_FAILED'); } });
  try {
    assert.deepEqual(await r.promise, { ok: false, error: 'MCP_CONFIG_FAILED' });
    assert.equal(fs.existsSync(r.record), false);
    assert.ok(b.calls.some((c) => c.type === MSG.RUN_FAIL && c.payload.reason === 'MCP_CONFIG_FAILED'));
  } finally { run.cleanup(); }
});

test('원격에서 최신을 받지 못해도 사본이 있으면 rooms_fetch_stale 을 claude 실행 전에 보내고, 안내문에 표시하고, 실행은 성공한다', async () => {
  const a = setup();
  await ensureWorktree({ sourcePath: repo.local, worktreePath: repo.wt, branch: repo.branch });
  fs.renameSync(repo.bare, `${repo.bare}.gone`); // 원격에 닿지 못하게(주소는 그대로라 점검은 통과)
  const { result, rec } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(result, { ok: true });
  const stale = eventsOf(a, 'rooms_fetch_stale');
  assert.deepEqual(stale.map((c) => c.payload.event.repos), [[{ name: 'r', branch: 'feature/ABC-9' }]]);
  const first = a.calls.findIndex((c) => c.type === MSG.RUN_EVENT);
  assert.equal(a.calls[first].payload.event.type, 'rooms_fetch_stale'); // claude 가 내는 이벤트보다 앞
  assert.ok(argAfter(rec.argv, '--append-system-prompt').includes('(원격에서 최신을 받지 못해 이전 사본)'));
});

// ---- 점검 후속(2026-12-01) ----

test('대화 원본 올리기가 실패하면 RUN_FINISH 없이 RUN_FAIL (원본은 RUN_FINISH 에 싣지 않는다)', async () => {
  const a = setup();
  a.http.transcriptError = 'TRANSCRIPT_TOO_BIG';
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(result, { ok: false, error: 'TRANSCRIPT_TOO_BIG' });
  assert.equal(a.calls.some((c) => c.type === MSG.RUN_FINISH), false);
  assert.deepEqual(a.calls.at(-1), { type: MSG.RUN_FAIL, payload: { requestId: 42, reason: 'TRANSCRIPT_TOO_BIG' } });
});

test('서버가 건너뛴 레포(skippedRepoIds)는 맞춘 상태로 기록하지 않고, 나머지는 기록한다', async () => {
  const ok = setup({ finishReply: { newVersion: 2, skippedRepoIds: [] } });
  await runDone(ok, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'src/new.txt' });
  assert.equal(ok.applied.length, 1);
  assert.equal(ok.applied[0][0], 1);
  assert.ok(ok.applied[0][1]); // 올린 스냅샷

  const skipped = setup({ finishReply: { newVersion: 2, skippedRepoIds: [1] } });
  const { result } = await runDone(skipped, { FAKE_TRANSCRIPT: 'x', FAKE_REPO_WRITE: 'src/new.txt' });
  assert.equal(result.ok, true);
  assert.deepEqual(skipped.applied, []); // 사본은 서버와 다르다 — 다음 맞추기가 3-way 로 합치게 둔다
});

test('heartbeat 가 running:false 로 답하면 claude 를 끝내고 RUN_FINISH·RUN_FAIL 을 보내지 않는다', async () => {
  const a = setup({ heartbeat: () => ({ running: !fs.existsSync(path.join(tmp, 'record.json')) }) }); // claude 가 뜬 뒤부터 서버가 "이미 끝난 실행"이라고 답한다
  a.heartbeatMs = 50;
  const t0 = Date.now();
  const { result, rec } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_SLEEP_MS: '20000' });
  assert.deepEqual(result, { ok: false, error: 'SUPERSEDED' });
  assert.ok(Date.now() - t0 < 15000, '20초 기다리지 않고 끝났다');
  assert.ok(rec); // claude 는 떴다가 종료됐다
  const types = a.calls.map((c) => c.type);
  assert.equal(types.includes(MSG.RUN_FINISH), false);
  assert.equal(types.includes(MSG.RUN_FAIL), false);
  assert.deepEqual(a.closed, [42]);
});

test('beforeSync(공유 파일 올리기)가 실패하면 실행하지 않고 그 사유로 RUN_FAIL, 직접 고친 파일은 서버 내용으로 덮이지 않는다', async () => {
  const a = setup();
  const roomDir = roomDirOf(5);
  const shared = path.join(roomDir, 'shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'a.md'), '내가 고침');
  fs.writeFileSync(path.join(shared, 'new.md'), '새 파일');
  fs.writeFileSync(path.join(roomDir, 'shared-synced.json'), JSON.stringify({ 'a.md': sha('v1') }));
  let manifestCalls = 0;
  const http = {
    ...a.http,
    getManifest: async () => (manifestCalls++, [{ path: 'a.md', sha256: sha('v1') }]),
    uploadShared: async () => { throw new Error('FILE_TOO_LARGE'); }, // 올리기 실패
  };
  const ss = createSharedSync({ getClient: () => ({ http, request: async () => ({}) }), roomDirOf, isRunning: () => false, watch: () => ({ on() {}, close() {} }) });
  a.http = http;
  a.beforeSync = () => ss.pushLocal(5);
  const { result, rec } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(result, { ok: false, error: 'FILE_TOO_LARGE' });
  assert.equal(rec, null); // claude 는 실행되지 않았다
  assert.equal(manifestCalls, 0); // 받기까지 가지 않았다
  assert.deepEqual(a.calls.map((c) => c.type), [MSG.RUN_HEARTBEAT, MSG.RUN_FAIL]);
  assert.deepEqual(a.calls.at(-1).payload, { requestId: 42, reason: 'FILE_TOO_LARGE' });
  assert.equal(fs.readFileSync(path.join(shared, 'a.md'), 'utf8'), '내가 고침');
  assert.equal(fs.readFileSync(path.join(shared, 'new.md'), 'utf8'), '새 파일');
});

test('실행의 받기도 sharedBase 기준으로 직접 고친 공유 파일을 덮거나 지우지 않는다', async () => {
  const a = setup();
  const shared = path.join(roomDirOf(5), 'shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'a.md'), '내가 고침');
  fs.writeFileSync(path.join(shared, 'new.md'), '새 파일');
  a.http.getManifest = async () => [{ path: 'a.md', sha256: sha('v1') }];
  a.sharedBase = () => new Map([['a.md', sha('v1')]]);
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(shared, 'a.md'), 'utf8'), '내가 고침');
  assert.equal(fs.readFileSync(path.join(shared, 'new.md'), 'utf8'), '새 파일');
});

test('slimEvent: user 이벤트의 tool_result 본문은 앞 200자(배열이면 text 만 합쳐서), tool_use_result 는 뺀다. assistant 는 그대로', () => {
  const big = 'A'.repeat(5000);
  const user = { type: 'user', session_id: 's', tool_use_result: { output: big }, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu1', content: `Async agent launched successfully.\n${big}` },
    { type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: [{ type: 'text', text: 'x'.repeat(150) }, { type: 'image', source: {} }, { type: 'text', text: 'y'.repeat(150) }] },
    { type: 'text', text: '다른 블록은 그대로' },
  ] } };
  const copy = JSON.parse(JSON.stringify(user));
  const out = slimEvent(user);
  assert.deepEqual(user, copy); // 원본은 건드리지 않는다
  assert.equal('tool_use_result' in out, false);
  const [r1, r2, t] = out.message.content;
  assert.equal(r1.content.length, 200);
  assert.ok(r1.content.startsWith('Async agent launched')); // 화면이 읽는 접두어
  assert.deepEqual([r1.tool_use_id, r2.tool_use_id, r2.is_error], ['tu1', 'tu2', true]);
  assert.equal(r2.content, `${'x'.repeat(150)}${'y'.repeat(50)}`); // text 블록만 합쳐 앞 200자
  assert.deepEqual(t, { type: 'text', text: '다른 블록은 그대로' });
  assert.equal(out.session_id, 's');
  assert.equal(slimEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: '😀'.repeat(150) }] } }).message.content[0].content.includes('\ud83d\n'), false);
  const asst = { type: 'assistant', message: { content: [{ type: 'text', text: big }] } };
  assert.equal(slimEvent(asst), asst);
});

test('서버로 올라가는 RUN_EVENT 는 tool_result 가 잘리고 tool_use_result 가 빠진다', async () => {
  const a = setup();
  await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_STREAM: path.join(fx, 'stream-toolresult.jsonl') });
  const evs = a.calls.filter((c) => c.type === MSG.RUN_EVENT).map((c) => c.payload.event);
  const users = evs.filter((e) => e.type === 'user');
  assert.equal(users.length, 2);
  assert.equal('tool_use_result' in users[0], false);
  assert.equal(users[0].message.content[0].content.length, 200);
  assert.ok(users[0].message.content[0].content.startsWith('Async agent launched successfully.'));
  assert.equal(users[0].message.content[0].tool_use_id, 'tu1');
  assert.equal(users[1].message.content[0].content.length, 200);
  const asst = evs.find((e) => e.type === 'assistant');
  assert.equal(asst.message.content[0].text.length, 500); // assistant 는 그대로
});

test('바로 앞 실행을 이 맥이 성공시켰고 로컬 원본이 그대로면 원본을 받지 않는다. 실패 뒤·파일이 바뀐 뒤·버전이 다르면 받는다', async () => {
  const a = setup(); // RUN_FINISH 응답 newVersion 1
  a.transcriptMarks = new Map();
  let downloads = 0;
  const write = writeTranscript('{"t":"서버"}\n');
  a.http.downloadTranscript = async (...x) => { downloads++; return write(...x); };
  const go = async () => (await runDone(a, { FAKE_TRANSCRIPT: '{"t":"로컬"}\n' })).result;
  assert.deepEqual(await go(), { ok: true }); // 첫 실행(세션 없음)
  a.runStart = { ...a.runStart, sessionId: SID, transcriptVersion: 1 };
  assert.deepEqual(await go(), { ok: true });
  assert.equal(downloads, 0, '버전·세션·지문이 같아 받지 않았다');

  a.http.transcriptError = 'UP_FAIL'; // 이번 실행은 실패(claude 가 원본에 덧붙인 채로 끝남)
  assert.equal((await go()).ok, false);
  delete a.http.transcriptError;
  assert.deepEqual(await go(), { ok: true });
  assert.equal(downloads, 1, '실패한 실행 뒤에는 받는다');

  fs.appendFileSync(transcriptPath({ cwd: roomDirOf(5), sessionId: SID }), '{"터미널":1}\n'); // 로컬 원본이 바뀜
  await go();
  assert.equal(downloads, 2, '파일 지문이 다르면 받는다');

  a.runStart = { ...a.runStart, transcriptVersion: 2 }; // 다른 맥이 그 사이 실행
  await go();
  assert.equal(downloads, 3, '버전이 다르면 받는다');
});

test('실행 준비: 공유·원본 받기가 레포 사본 맞추기와 동시에 시작한다', async () => {
  const a = setup();
  let wtExisted = null;
  a.http.getManifest = async () => { wtExisted ??= fs.existsSync(worktreePath(5, a.roomState.repos[0])); return []; };
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x' });
  assert.deepEqual(result, { ok: true });
  assert.equal(wtExisted, false, '사본이 만들어지기 전에 받기가 시작됐다');
});

test('RUN_FINISH 성공 뒤에만 공유 기준을 넘긴다(시작 때 서버 내용 + 이번에 올린 결과), 끝난 뒤 sync 가 같은 파일을 다시 올리지 않는다', async () => {
  const a = setup();
  const index = 'i';
  a.http.getManifest = async () => [{ path: 'memory/INDEX.md', sha256: sha(index) }];
  a.http.downloadShared = async (_r, _p, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, index); };
  const ss = createSharedSync({ getClient: () => ({ http: a.http, request: async () => ({}) }), roomDirOf, isRunning: () => false, watch: () => ({ on() {}, close() {} }) });
  a.onSharedSynced = (snap) => ss.markSynced(5, snap);
  const { result } = await runDone(a, { FAKE_TRANSCRIPT: 'x', FAKE_SHARED_WRITE: 'outputs/r.md' });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(Object.fromEntries(ss.baseOf(5)), { 'memory/INDEX.md': sha(index), 'outputs/r.md': sha('결과물') });
  // 서버에도 r.md 가 생겼다. 끝난 뒤 sync 는 아무것도 올리지 않는다
  a.http.getManifest = async () => [{ path: 'memory/INDEX.md', sha256: sha(index) }, { path: 'outputs/r.md', sha256: sha('결과물') }];
  await ss.sync(5);
  assert.equal(a.calls.filter((c) => c.type === 'UPLOAD_SHARED').length, 0);

  const b = setup({ finishError: 'VERSION_MISMATCH' });
  let marked = false;
  b.onSharedSynced = () => { marked = true; };
  b.transcriptMarks = new Map([[5, { version: 3, sessionId: SID, size: 0, mtimeMs: 0 }]]);
  assert.equal((await runDone(b, { FAKE_TRANSCRIPT: 'x', FAKE_SHARED_WRITE: 'outputs/r.md' })).result.ok, false);
  assert.equal(marked, false, 'RUN_FINISH 가 거절되면 기준을 넘기지 않는다');
  assert.equal(b.transcriptMarks.has(5), false, '거절된 실행 뒤에는 원본 지문도 없다(다음 실행이 받는다)');
});

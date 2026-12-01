import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { batonHome } from '../localConfig.js';
import { safeDirName } from './preflight.js';

const run = promisify(execFile);

// 실패하면 stderr 를 error.message 에 담아 던진다(호출부가 거절·충돌을 구분하는 데 쓴다). raw 는 앞뒤 공백을 그대로 둔다
export async function git(args, timeout = 15000, { raw = false, maxBuffer } = {}) {
  try {
    const r = await run('git', args, { timeout, maxBuffer, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return raw ? r.stdout : r.stdout.trim();
  } catch (e) {
    const err = new Error(`${e.stderr || e.message}`.trim());
    err.code = e.code;
    err.stdout = e.stdout;
    throw err;
  }
}

export const NET = 60000;

/** 방 전용 작업 폴더 경로 */
export const worktreePath = (roomId, repo) =>
  path.join(batonHome(), String(roomId), 'repos', `${repo.id}-${safeDirName(repo.name)}`);

export const isProtectedBranch = (branch) => /^(main|master|develop|production)$|^(release|hotfix)\//.test(branch ?? '');

// 남이 준 값이 git 옵션·특수 표기로 읽히지 않게 한다
export async function assertBranch(branch) {
  if (typeof branch !== 'string' || !branch || branch.startsWith('-')) throw new Error('BAD_BRANCH');
  try { await git(['check-ref-format', `refs/heads/${branch}`]); } catch { throw new Error('BAD_BRANCH'); }
}

export const fetchBranch = (cwd, branch) =>
  git(['-C', cwd, 'fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], NET);

async function isWorktree(dir) {
  if (!fs.existsSync(dir)) return false;
  try {
    const top = await git(['-C', dir, 'rev-parse', '--show-toplevel']);
    return fs.realpathSync(top) === fs.realpathSync(dir);
  } catch { return false; }
}

/**
 * 사본 폴더가 있는데 worktree 가 아니면(원본 레포 폴더를 옮겨 사본의 .git 이 옛 위치를 가리킴) 새 원본에서 `git worktree repair <사본>` 으로 고친다
 * @returns {Promise<boolean>} 쓸 수 있는 worktree 인가
 */
export async function repairWorktree({ sourcePath, worktreePath: wt }) {
  if (await isWorktree(wt)) return true;
  if (!sourcePath || !fs.existsSync(path.join(wt, '.git'))) return false;
  await git(['-C', sourcePath, 'worktree', 'repair', wt]).catch(() => {});
  return isWorktree(wt);
}

/**
 * 원본에서 origin/<branch> 를 받고, 사본(작업 폴더)이 없으면 그 커밋에서 detached 로 만든다. 있으면 건드리지 않는다
 * (사본을 서버 상태로 맞추는 일은 codeSync 가 한다)
 * 원격에서 받지 못해도 사본이 이미 있으면 그 사본을 쓰고 stale 로 알린다(없는 브랜치·사본 없음은 던진다)
 * @returns {Promise<{created: boolean, stale?: true}>}
 * @throws BAD_BRANCH | BRANCH_NOT_ON_REMOTE | FETCH_FAILED | WORKTREE_FAILED
 */
export async function ensureWorktree({ sourcePath, worktreePath: wt, branch }) {
  await assertBranch(branch);
  try {
    await fetchBranch(sourcePath, branch);
  } catch (e) {
    const heads = await git(['-C', sourcePath, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).catch(() => null);
    if (heads !== '') console.error(`원격에서 받기 실패: ${sourcePath} ${branch}\n${e.message}`); // 인증·네트워크 원인은 이 stderr 로만 알 수 있다
    if (heads === '') throw new Error('BRANCH_NOT_ON_REMOTE');
    if (await repairWorktree({ sourcePath, worktreePath: wt })) return { created: false, stale: true };
    throw new Error('FETCH_FAILED');
  }
  if (await repairWorktree({ sourcePath, worktreePath: wt })) return { created: false };
  try {
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    await git(['-C', sourcePath, 'worktree', 'prune']); // 폴더만 지워진 옛 등록 정리
    await git(['-C', sourcePath, 'worktree', 'add', '--detach', wt, `origin/${branch}`]);
  } catch { throw new Error('WORKTREE_FAILED'); }
  return { created: true };
}

/** 사본 폴더를 변경 여부와 상관없이 지운다(다음 맞추기 때 새로 만들어진다) */
export async function discardWorktree({ sourcePath, worktreePath: wt }) {
  fs.rmSync(wt, { recursive: true, force: true });
  if (sourcePath) await git(['-C', sourcePath, 'worktree', 'prune']).catch(() => {});
}

const DIFF_LIMIT = 60 * 1024;

/**
 * 작업 폴더의 바뀐 파일·diff(앞 60KB)·방 브랜치보다 앞선 커밋 수. 추적 안 된 파일은 files 에만 나온다
 * @returns {Promise<{files: {status: string, path: string}[], diff: string, truncated: boolean, ahead: number}>}
 */
export async function pendingChanges({ worktreePath: wt, branch }) {
  await assertBranch(branch);
  const entries = (await git(['-C', wt, 'status', '--porcelain', '-z', '-uall'], 15000, { raw: true })).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const status = entries[i].slice(0, 2).trim();
    files.push({ status, path: entries[i].slice(3) });
    if (/^[RC]/.test(entries[i])) i++; // 이름 바꾸기·복사는 다음 항목이 원래 경로
  }
  let diff;
  try {
    diff = await git(['-C', wt, 'diff', '--no-ext-diff', 'HEAD'], 30000, { raw: true, maxBuffer: 50 * 1024 * 1024 });
  } catch (e) {
    if (e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e;
    diff = e.stdout; // 너무 크면 받은 앞부분만 쓴다
  }
  const bytes = Buffer.from(diff);
  const truncated = bytes.length > DIFF_LIMIT;
  if (truncated) diff = bytes.subarray(0, DIFF_LIMIT).toString('utf8').replace(/\uFFFD$/, '');
  const ahead = Number(await git(['-C', wt, 'rev-list', '--count', `origin/${branch}..HEAD`]).catch(() => '0'));
  return { files, diff, truncated, ahead };
}

/**
 * 방 작업 폴더들의 추적 파일 중 query 가 들어간 것(대소문자 무시, 최대 50개)
 * @returns {Promise<{repoId: number, name: string, path: string, mention: string}[]>}
 */
export async function listRepoFiles({ roomId, repos, query }) {
  const q = String(query ?? '').toLowerCase();
  const out = [];
  for (const repo of repos) {
    const wt = worktreePath(roomId, repo);
    if (!fs.existsSync(wt)) continue;
    let list;
    try { list = (await git(['-C', wt, 'ls-files', '-z'], 15000, { raw: true, maxBuffer: 64 * 1024 * 1024 })).split('\0'); } catch { continue; }
    for (const p of list) {
      if (!p || !p.toLowerCase().includes(q)) continue;
      out.push({ repoId: repo.id, name: repo.name, path: p, mention: `repos/${path.basename(wt)}/${p}` });
      if (out.length >= 50) return out;
    }
  }
  return out;
}

/**
 * 안 올린 변경이 없으면 작업 폴더를 지운다. branch 를 모르면 어느 원격 브랜치에도 없는 커밋으로 대신 검사한다
 * @returns {Promise<{removed: boolean, reason?: 'DIRTY'|'UNPUSHED'}>}
 */
export async function removeWorktree({ sourcePath, worktreePath: wt, branch }) {
  if (!fs.existsSync(wt)) {
    await git(['-C', sourcePath, 'worktree', 'prune']).catch(() => {});
    return { removed: true };
  }
  if (await git(['-C', wt, 'status', '--porcelain'])) return { removed: false, reason: 'DIRTY' };
  const range = branch ? [`origin/${branch}..HEAD`] : ['HEAD', '--not', '--remotes'];
  // 확인할 수 없으면(참조 없음 등) 지우지 않는 쪽으로
  const ahead = Number(await git(['-C', wt, 'rev-list', '--count', ...range]).catch(() => '1'));
  if (ahead > 0) return { removed: false, reason: 'UNPUSHED' };
  await git(['-C', sourcePath, 'worktree', 'remove', wt]);
  return { removed: true };
}

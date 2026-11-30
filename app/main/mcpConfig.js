// 방에서 쓸 커넥터(MCP 서버) 목록 읽기와 방별 끄기. 끄는 목록은 Claude Code 가 폴더별로 읽는
// ~/.claude.json 의 projects[<폴더>].disabledMcpServers 에 쓴다(Baton 의 localConfig 가 진실의 원천)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const STATUS = [['✔', 'connected'], ['✘', 'failed'], ['!', 'needsAuth'], ['⊘', 'disabled']];

/** 서버 이름으로 묶음을 정한다: 계정에 연결한 도구 / 플러그인 도구 / 내 맥에 설치한 도구 */
export const mcpGroupOf = (name) => (name.startsWith('claude.ai ') ? 'account' : name.startsWith('plugin:') ? 'plugin' : 'local');

/**
 * `claude mcp list` 출력 글을 줄 단위로 읽는다. 줄 모양: `<이름>: <실행 대상> - <✔|✘|!|⊘> <상태 글>`
 * 이름에는 콜론이 들어갈 수 있어(plugin:a:b) 첫 ": " 에서, 실행 대상에는 " - " 가 들어갈 수 있어 마지막 " - " 에서 자른다. 못 읽는 줄(머리말 등)은 건너뛴다
 * @returns {{name: string, group: 'local'|'account'|'plugin', status: 'connected'|'failed'|'needsAuth'|'disabled', detail: string}[]}
 */
export function parseMcpList(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const i = line.indexOf(': ');
    const j = line.lastIndexOf(' - ');
    if (i <= 0 || j < i) continue;
    const tail = line.slice(j + 3).trim();
    const hit = STATUS.find(([mark]) => tail.startsWith(mark));
    if (!hit) continue;
    const name = line.slice(0, i);
    out.push({ name, group: mcpGroupOf(name), status: hit[1], detail: tail.slice(1).trim() });
  }
  return out;
}

/**
 * 방 작업 폴더에서 `claude mcp list` 를 돌려 읽는다(약 8초). 입력은 바로 닫는다(열어 두면 몇 초 더 기다린다)
 * @param {{cwd: string, claudeBin?: string, run?: Function}} p
 */
export async function listMcp({ cwd, claudeBin = process.env.CLAUDE_BIN || 'claude', run } = {}) {
  const { stdout } = await runMcp(['mcp', 'list'], { cwd, claudeBin, run, timeout: 60000 });
  return parseMcpList(stdout);
}

/**
 * 방 작업 폴더에서 `claude mcp login <이름>` 을 돌린다. 브라우저가 열려 인증한다(claude.ai 커넥터는 claude.ai 인증 화면을 열고 바로 끝난다)
 * @param {{cwd: string, name: string, claudeBin?: string, run?: Function}} p
 */
export async function loginMcp({ cwd, name, claudeBin = process.env.CLAUDE_BIN || 'claude', run } = {}) {
  if (typeof name !== 'string' || !name || name.startsWith('-')) throw new Error('INVALID_INPUT'); // 옵션으로 읽히지 않게
  await runMcp(['mcp', 'login', name], { cwd, claudeBin, run, timeout: 300000 }); // 브라우저 인증을 기다리는 서버도 있어 넉넉히
}

// claude 를 API 키 없이, 입력을 바로 닫고 실행한다(열어 두면 몇 초 더 기다린다)
async function runMcp(args, { cwd, claudeBin, run, timeout }) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  const exec = run ?? (async (bin, a, opts) => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const p = promisify(execFile)(bin, a, opts);
    p.child.stdin?.end();
    return p;
  });
  fs.mkdirSync(cwd, { recursive: true });
  return exec(claudeBin, args, { cwd, env, timeout });
}

/** Claude Code 설정 파일 경로. 테스트는 BATON_CLAUDE_JSON 으로 임시 파일을 준다 */
export const claudeJsonPath = () => process.env.BATON_CLAUDE_JSON || path.join(os.homedir(), '.claude.json');

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((v, k) => v === [...b].sort()[k]);

/**
 * 그 폴더 항목의 disabledMcpServers 만 names 로 바꾼다. 읽기 → 그 항목만 고치기 → 같은 폴더 임시 파일 → rename 을 짧게 한다
 * 이미 같은 값이면 쓰지 않는다. 읽히지 않는 JSON 이면 쓰지 않고 던진다(파일을 덮어쓰지 않는다)
 * ponytail: 읽기와 rename 사이에 다른 프로세스가 쓰면 그 변경이 사라진다 — 실행 직전마다 다시 적용하므로 이 값은 회복된다
 * @returns {boolean} 실제로 썼는지
 */
export function writeDisabledMcp({ file = claudeJsonPath(), dir, names }) {
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw new Error('CLAUDE_JSON_UNREADABLE'); }
  let cfg = {};
  if (raw !== null) {
    try { cfg = JSON.parse(raw); } catch { throw new Error('CLAUDE_JSON_UNREADABLE'); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('CLAUDE_JSON_UNREADABLE');
  }
  const projects = cfg.projects && typeof cfg.projects === 'object' ? cfg.projects : {};
  const entry = projects[dir];
  const now = Array.isArray(entry?.disabledMcpServers) ? entry.disabledMcpServers : [];
  if (sameSet(now, names)) return false;
  const next = { ...cfg, projects: { ...projects, [dir]: { ...entry, disabledMcpServers: [...names] } } };
  const tmp = `${file}.baton-tmp-${randomBytes(6).toString('hex')}`;
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* 새 파일 */ }
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode });
  fs.renameSync(tmp, file);
  return true;
}

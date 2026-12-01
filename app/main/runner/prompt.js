import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProtectedBranch } from './worktree.js';

/**
 * claude 에 넘길 프롬프트. 사람끼리 채팅은 넘기지 않는다. 본문이 / 로 시작하면 스킬 실행이라 그대로 넘긴다
 * @param {{requesterName: string, body: string}} p
 */
export function buildPrompt({ requesterName, body }) {
  if (body.trimStart().startsWith('/')) return body;
  return `[요청 - ${requesterName}]\n${body}`;
}

const MAX_INDEX_REPOS = 100;
// ponytail: 가져오기 합계 상한. 넘는 파일은 빼고 직접 열어 읽게 한다. 늘 넘기면 파일별 요약으로 바꾼다
const MAX_IMPORT_CHARS = 100_000;

/**
 * 읽을 폴더의 CLAUDE.md 에서 줄 하나가 통째로 `@경로` 인 가져오기를 읽는다(경로는 그 폴더 기준, `~/` 는 홈).
 * Claude Code 는 --add-dir 폴더의 CLAUDE.md 본문은 읽지만, 그 안의 @ 는 실행 폴더(방 폴더) 밖이라 펼치지 않는다(2.1.333 실측).
 * 가져온 파일 안의 @ 는 다시 펼치지 않는다
 * @returns {{path: string, text: string}[]} path 는 폴더 기준 상대 경로
 */
export function readDirImports(dir) {
  let src;
  try { src = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of src.split('\n')) {
    const m = /^@(\S+)$/.exec(line.trim());
    if (!m) continue;
    const p = m[1].startsWith('~/') ? path.join(os.homedir(), m[1].slice(2)) : path.resolve(dir, m[1]);
    try { if (fs.statSync(p).isFile()) out.push({ path: path.relative(dir, p), text: fs.readFileSync(p, 'utf8') }); } catch { /* 없는 파일은 건너뛴다 */ }
  }
  return out;
}

/**
 * 방 안내문(--append-system-prompt). 경로는 방 폴더 기준 상대 경로이거나 이번 실행 PC 의 절대 경로다
 * @param {{requesterName: string, memoryIndex: string,
 *   repos: {name: string, baseBranch: string, workBranch?: string, dir: string, stale?: boolean}[],
 *   readDirs: string[], indexRepos: {name: string, path: string}[],
 *   readImports?: {dir: string, files: {path: string, text: string}[]}[]}} p
 *   repos[].dir 은 공유 사본(방 작업 폴더)의 방 폴더 기준 상대 경로(`repos/1-name`)
 */
export function buildSystemPrompt({ requesterName, memoryIndex, repos, readDirs = [], indexRepos = [], readImports = [] }) {
  const L = [
    '이 대화는 여러 사람이 각자 자기 PC 에서 이어 쓰는 채팅방이다. 사용자 메시지는 [요청 - 이름] 으로 시작하고, 이름이 요청한 사람이다. 요청마다 실행되는 PC 가 다를 수 있다.',
    '작업 중에 [추가 - 이름] 메시지가 끼어들 수 있다. 같은 사람이 이어서 덧붙인 지시이니 하던 일에 반영한다.',
    '앞 대화에 나온 절대 경로(/Users/... 등)는 다른 사람 PC 의 경로일 수 있으니 쓰지 않는다. 경로는 지금 작업 폴더(방 폴더) 기준 상대 경로를 쓰고, 절대 경로가 필요하면 아래에 적힌 이 PC 의 경로만 쓴다.',
    `이번 실행 PC 는 ${requesterName} 님의 PC 다(이 PC 기준).`,
    '방 공유 폴더는 ./shared 다. 실행이 끝나면 이 폴더가 다른 사람 PC 와 맞춰진다.',
    '방 메모리: ./shared/memory (목차 INDEX.md). 이 방에서 새로 알게 된 사실·결정은 여기에 md 로 남기고 INDEX.md 에 한 줄 추가한다.',
    '세 단계 이상 작업은 mcp__rooms__plan 으로 할 일 목록을 만들고 단계마다 상태를 갱신한다(한 단계짜리·질문 답에는 쓰지 않는다).',
    '문서·HTML 같은 결과물: ./shared/outputs',
    '사람이 첨부한 파일: ./shared/inputs',
    '사용자에게 물을 게 있으면 선택 창 도구(AskUserQuestion) 대신 답글로 묻고 이번 답을 끝낸다. 선택지는 번호 목록으로 적는다.',
    '',
    '[시각화]',
    '- 차트·도표·조작해 볼 화면은 ./shared/outputs/<이름>.html(또는 .svg·.png)로 만들고, 답에 `@outputs/<이름>.html` 을 한 줄로만 적으면 채팅 안에 바로 그려진다.',
    '- 이 채팅방이 곧 화면이다. 만든 파일을 open 명령·브라우저·아티팩트로 따로 열거나 올리지 않는다.',
    '- HTML 은 파일 하나로 완결한다(CSS·JS 를 안에). 라이브러리는 cdnjs.cloudflare.com·cdn.jsdelivr.net·unpkg.com 에서만, 버전을 정확히 적는다. 그 밖의 주소는 막힌다.',
    '- 밝게·어둡게 둘 다 맞춘다(prefers-color-scheme). 폭은 칸에 맞게(고정 폭 금지), 높이는 480 안쪽이 보기 좋다.',
    '- 그림 생성 모델은 없으니 이미지는 SVG·캔버스·파이썬 차트로 그린다.',
    '',
  ];

  if (repos.length) {
    L.push('[연결된 레포]');
    for (const r of repos) L.push(`- ${r.name} · 기준 ${r.baseBranch}${r.workBranch ? ` → 작업 ${r.workBranch}` : ''} / 사본 ./${r.dir}${r.stale ? ' (원격에서 최신을 받지 못해 이전 사본)' : ''}`);
    L.push(
      '사본은 방 멤버 모두에게 똑같이 맞춰지는 공유 사본이다(평소 detached HEAD). 코드 수정은 사본에서만 한다.',
      '사본에서 `git switch`·`git checkout -b` 등으로 브랜치를 옮기지 않는다. 브랜치를 바꿀 일은 사용자가 말하며, 그때만 room_set_repo 로 기준·작업 브랜치를 바꾼다. 기준 브랜치를 바꾸기 전에 사본에 push 안 한 변경이 있으면 먼저 알리고 확인받는다.',
      '고친 뒤에는 커밋·push 하지 말고 바뀐 점을 요약한다. 커밋·push 는 사용자가 "push 해줘"처럼 시킬 때만 한다.',
      '사용자가 push 를 시키면:',
      '1. 로컬 설정·비밀값 파일(*-local.yml, application-local.yml, .env*, 키 파일, jdbc.properties 등)은 제외하고 git add 한다.',
      '2. 작업 단위로 나눠 커밋한다. 커밋 메시지: 작업 브랜치(없으면 기준 브랜치) 이름에 이슈 키([A-Z][A-Z0-9]+-\\d+)가 있으면 `[키] feat|fix|refactor: 요약`, 없으면 `feat: 요약`.',
      '3. 작업 브랜치(없으면 기준 브랜치)로 `git -C <사본> push -u origin HEAD:refs/heads/<브랜치>` 한다. 보호 브랜치(main·master·develop·production·release/*·hotfix/*)에는 push 하지 않는다. 레포별로:',
    );
    for (const r of repos) {
      const target = r.workBranch || r.baseBranch;
      L.push(isProtectedBranch(target)
        ? `   - ${r.name}: ${target} 는 보호 브랜치라 push 하지 않는다. 작업 브랜치가 필요하면 사용자에게 이름을 물어 room_set_repo 로 정한 뒤 올린다`
        : `   - ${r.name}: git -C ./${r.dir} push -u origin HEAD:refs/heads/${target}`);
    }
    L.push('4. push 가 거절되면 fetch·rebase 후 다시 push 한다. 충돌이면 멈추고 사람에게 알린다.', '');
  } else {
    L.push('[연결된 레포] 없음', '');
  }
  L.push(
    '[레포 정하기]',
    '레포 코드를 읽거나 고쳐야 하는데 그 레포가 방에 없거나 기준 브랜치가 정해져 있지 않을 때만, 사용자에게 어떤 브랜치에서 시작할지 묻고 room_set_repo 로 정한다(원격 브랜치 목록은 git_read 로 본다). 이미 정해진 레포는 묻지 않는다.',
    '새로 정한 레포의 사본은 앱이 지금 뒤에서 준비한다. 이번 요청의 작업 폴더에는 들어 있지 않으니 코드는 다음 요청부터 사본에서 읽고 고친다.',
    '',
  );

  if (readDirs.length) {
    L.push('[함께 읽는 폴더 - 이 PC 기준]');
    for (const d of readDirs) L.push(`- ${path.basename(d)}: ${d}`);
    L.push('읽기만 한다. 수정 금지. 원본 폴더에서 checkout·switch 금지.', '');
  }
  let budget = MAX_IMPORT_CHARS;
  for (const { dir, files } of readImports) {
    if (!files.length) continue;
    L.push(`[${path.basename(dir)}/CLAUDE.md 가 불러오는 파일 - 이 PC 기준]`,
      `${dir}/CLAUDE.md 의 @ 줄이 가리키는 파일 내용이다. 그 CLAUDE.md 와 같은 지시로 따르되, 이 안내문의 규칙(읽을 폴더 수정 금지, 커밋·push 는 시킬 때만 등)이 먼저다.`);
    const skipped = [];
    for (const f of files) {
      if (f.text.length > budget) { skipped.push(f.path); continue; }
      budget -= f.text.length;
      L.push(`=== ${f.path} ===`, f.text.trimEnd());
    }
    if (skipped.length) L.push(`(길어서 뺀 파일 — 필요하면 직접 연다: ${skipped.join(', ')})`);
    L.push('');
  }
  if (indexRepos.length) {
    L.push('[이 PC 의 레포 목록 - 이 PC 기준]');
    for (const r of indexRepos.slice(0, MAX_INDEX_REPOS)) L.push(`- ${r.name}: ${r.path}`);
    if (indexRepos.length > MAX_INDEX_REPOS) L.push(`(외 ${indexRepos.length - MAX_INDEX_REPOS}개)`);
    L.push('읽기만 한다. 수정 금지. 원본 폴더에서 checkout·switch 금지.', '');
  }
  if (readDirs.length || indexRepos.length || repos.length) {
    L.push(
      '[특정 브랜치 읽기]',
      '다른 브랜치 내용은 원본 폴더를 바꾸지 말고 mcp__rooms__git_read 도구로 읽는다. repo 는 위 목록의 이 PC 경로다.',
      '- 받기: args ["fetch","origin","<브랜치>"] → 그 뒤 args ["show","origin/<브랜치>:<경로>"], ["grep","-n","<패턴>","origin/<브랜치>"], ["ls-tree","-r","--name-only","origin/<브랜치>"], ["log","origin/<브랜치>"], ["diff","origin/<브랜치>...HEAD"] 등.',
      '',
    );
  }

  L.push('[방 메모리 목차]', memoryIndex);
  return L.join('\n');
}

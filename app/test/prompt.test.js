import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPrompt, buildSystemPrompt, readDirImports } from '../main/runner/prompt.js';

test('사람끼리 채팅(chatsSince)은 무시하고 요청만 넘긴다', () => {
  const chatsSince = [{ name: 'B', body: '페이징은 빼도 될 듯' }];
  assert.equal(buildPrompt({ chatsSince, requesterName: 'A', body: '페이징 빼고 구현해줘' }), '[요청 - A]\n페이징 빼고 구현해줘');
  assert.equal(buildPrompt({ requesterName: 'A', body: '해줘\n두 줄' }), '[요청 - A]\n해줘\n두 줄');
});

test('/ 로 시작하는 본문은 감싸지 않고 그대로(스킬 실행)', () => {
  assert.equal(buildPrompt({ requesterName: 'A', body: '/review 123 --fast' }), '/review 123 --fast');
  assert.equal(buildPrompt({ requesterName: 'A', body: '/plugin:skill 인자' }), '/plugin:skill 인자');
  assert.equal(buildPrompt({ requesterName: 'A', body: 'a /b' }), '[요청 - A]\na /b');
});

test('안내문: 레포 없음이어도 레포 정하기 규칙이 있다, 목록 상한', () => {
  const none = buildSystemPrompt({ requesterName: 'A', memoryIndex: '- m', repos: [] });
  assert.ok(none.includes('[연결된 레포] 없음') && none.endsWith('[방 메모리 목차]\n- m'));
  assert.ok(none.includes('room_set_repo') && none.includes('그 레포가 방에 없거나 기준 브랜치가 정해져 있지 않을 때만'));
  assert.ok(!none.includes('[이 PC 의 레포 목록'));
  assert.ok(none.includes('사람이 첨부한 파일: ./shared/inputs'));
  assert.ok(none.includes('[추가 - 이름] 메시지가 끼어들 수 있다'));
  assert.ok(none.includes('세 단계 이상 작업은 mcp__rooms__plan 으로 할 일 목록을 만들고'));

  const sys = buildSystemPrompt({
    requesterName: 'A', memoryIndex: '(아직 없음)', repos: [],
    indexRepos: Array.from({ length: 120 }, (_, i) => ({ name: `r${i}`, path: `/home/me/r${i}` })),
  });
  assert.ok(sys.includes('- r99: /home/me/r99') && !sys.includes('- r100:') && sys.includes('(외 20개)'));
});

test('안내문: 레포 줄은 기준 → 작업(없으면 기준만) + 사본 경로, push 는 작업 브랜치(없으면 기준)로, 보호 브랜치는 금지', () => {
  const sys = buildSystemPrompt({
    requesterName: 'A', memoryIndex: '-',
    repos: [
      { name: 'api', baseBranch: 'release/15.7.0', workBranch: 'feature/NMRS-1', dir: 'repos/1-api' },
      { name: 'web', baseBranch: 'feature/ABC-1', workBranch: '', dir: 'repos/2-web' },
      { name: 'dev', baseBranch: 'develop', dir: 'repos/3-dev' },
      { name: 'rel', baseBranch: 'feature/ABC-2', workBranch: 'release/9', dir: 'repos/4-rel' },
    ],
  });
  assert.ok(sys.includes('- api · 기준 release/15.7.0 → 작업 feature/NMRS-1 / 사본 ./repos/1-api'));
  assert.ok(sys.includes('- web · 기준 feature/ABC-1 / 사본 ./repos/2-web') && !sys.includes('web · 기준 feature/ABC-1 →'));
  assert.ok(sys.includes('git -C ./repos/1-api push -u origin HEAD:refs/heads/feature/NMRS-1'));
  assert.ok(sys.includes('git -C ./repos/2-web push -u origin HEAD:refs/heads/feature/ABC-1'));
  // 기준이 보호 브랜치여도 작업 브랜치가 있으면 그쪽으로 올린다. 올릴 브랜치가 보호 브랜치면 금지
  assert.ok(sys.includes('dev: develop 는 보호 브랜치라 push 하지 않는다') && !sys.includes('refs/heads/develop'));
  assert.ok(sys.includes('rel: release/9 는 보호 브랜치라 push 하지 않는다') && !sys.includes('refs/heads/release/9'));
});

test('안내문: 브랜치를 옮기지 않고(U14), push 는 시킬 때만, 기준 변경 전 확인, 옛 안내(방이 따라온다·대기 브랜치)는 없다', () => {
  const sys = buildSystemPrompt({ requesterName: 'A', memoryIndex: '-', repos: [{ name: 'api', baseBranch: 'develop', workBranch: 'feature/X', dir: 'repos/1-api' }] });
  assert.ok(sys.includes('`git switch`·`git checkout -b` 등으로 브랜치를 옮기지 않는다'));
  assert.ok(sys.includes('그때만 room_set_repo 로 기준·작업 브랜치를 바꾼다') && sys.includes('push 안 한 변경이 있으면 먼저 알리고 확인받는다'));
  assert.ok(sys.includes('"push 해줘"') && sys.includes('작업 단위로 나눠 커밋') && sys.includes('`[키] feat|fix|refactor: 요약`'));
  assert.ok(sys.includes('새로 정한 레포의 사본은 앱이 지금 뒤에서 준비한다'));
  assert.ok(sys.includes('선택 창 도구(AskUserQuestion) 대신 답글로 묻고'));
  assert.ok(!sys.includes('방이 따라') && !sys.includes('아직 원격에 없음') && !sys.includes('switch -c'));
});

test('안내문: 원격에서 최신을 받지 못한 레포 줄에만 이전 사본 표시', () => {
  const sys = buildSystemPrompt({
    requesterName: 'A', memoryIndex: '-',
    repos: [
      { name: 'api', baseBranch: 'develop', dir: 'repos/1-api', stale: true },
      { name: 'web', baseBranch: 'main', dir: 'repos/2-web' },
    ],
  });
  assert.ok(sys.includes('- api · 기준 develop / 사본 ./repos/1-api (원격에서 최신을 받지 못해 이전 사본)'));
  assert.ok(sys.includes('- web · 기준 main / 사본 ./repos/2-web\n'));
});

test('안내문에 시각화 단락: @outputs 한 줄·CDN 세 곳·밝게어둡게', () => {
  const s = buildSystemPrompt({ requesterName: 'a', memoryIndex: '', repos: [] });
  for (const k of ['[시각화]', '@outputs/', 'cdnjs', 'jsdelivr', 'unpkg', 'prefers-color-scheme']) assert.ok(s.includes(k), k);
});

test('읽을 폴더 CLAUDE.md 의 @ 가져오기: 줄 전체가 @경로인 것만, 없는 파일·폴더는 건너뜀, 안내문에 내용을 붙임', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-'));
  try {
    fs.mkdirSync(path.join(dir, 'mem'));
    fs.writeFileSync(path.join(dir, 'mem', 'a.md'), '---\nname: a\n---\n규칙 A\n');
    fs.writeFileSync(path.join(dir, 'b.md'), '규칙 B');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# 목차\n@mem/a.md\n  @b.md  \n@없음.md\n설명 중 @mem/a.md 언급\n@mem\n');
    const files = readDirImports(dir);
    assert.deepEqual(files.map((f) => f.path), ['mem/a.md', 'b.md']);
    assert.deepEqual(readDirImports(path.join(dir, 'nope')), []);

    const s = buildSystemPrompt({ requesterName: 'A', memoryIndex: '-', repos: [], readDirs: [dir], readImports: [{ dir, files }] });
    assert.ok(s.includes(`[${path.basename(dir)}/CLAUDE.md 가 불러오는 파일 - 이 PC 기준]`));
    assert.ok(s.includes('=== mem/a.md ===\n---\nname: a\n---\n규칙 A') && s.includes('=== b.md ===\n규칙 B'));
    assert.ok(s.indexOf('=== b.md') < s.indexOf('[방 메모리 목차]'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('가져오기 합계가 상한(10만 자)을 넘으면 그 파일은 빼고 이름만 남긴다, 가져온 게 없으면 칸도 없다', () => {
  const big = { path: 'big.md', text: 'x'.repeat(100_001) };
  const s = buildSystemPrompt({ requesterName: 'A', memoryIndex: '-', repos: [], readImports: [{ dir: '/w', files: [{ path: 's.md', text: '작은 규칙' }, big] }] });
  assert.ok(s.includes('=== s.md ===') && !s.includes('=== big.md') && s.includes('(길어서 뺀 파일 — 필요하면 직접 연다: big.md)'));
  const none = buildSystemPrompt({ requesterName: 'A', memoryIndex: '-', repos: [], readImports: [{ dir: '/w', files: [] }] });
  assert.ok(!none.includes('불러오는 파일'));
});

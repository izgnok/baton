# 답 글 인용 · 사이드 채팅 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude 답에서 문단 안의 글을 골라 [인용](입력창에 `>` 로 넣기)과 [사이드 채팅에서 질문](방 세션을 갈라 내 맥에서만 읽기 전용으로 묻기)을 한다.

**Architecture:** 코어에 `sideChat.js`(방마다 사이드 세션 하나, `runClaude` 를 `--fork-session`·`--tools` 로 실행, 이벤트를 `side:event` 로 중계)를 더하고, 맥은 인용 글 규칙을 BatonKit `QuoteText` 로 고정한 뒤 사이드 채팅 모델·칸, 고를 수 있는 문단 뷰(`NSTextView`)와 고르기 메뉴를 얹는다. 서버는 바꾸지 않는다.

**Tech Stack:** Node 24(`node:test`, 가짜 claude `app/test/fixtures/fake-claude.mjs`), SwiftUI + AppKit(swiftc 직접 빌드, Swift Testing), 외부 의존성 추가 없음.

**Spec:** `docs/2026-12-01-quote-sidechat-design.md` (결정 Q1~Q4). 기존 설계에 결정 52 로 붙인다.

## Global Constraints

- 새 의존성(npm·Swift 패키지) 추가 금지. 맥은 `npm run mac`(swiftc) 로만 빌드한다.
- 주석·화면 문구는 한국어. 화면 문구는 설계 그대로: `인용`·`사이드 채팅에서 질문`·`사이드 채팅`(탭)·`읽기만 · 이 맥에만 남아요`·`방 대화를 받지 못했어요`·`다시 시도`·`중단`·`중단함`.
- 사이드 채팅 도구: `--tools Read,Grep,Glob,WebFetch,WebSearch`, `--allowedTools WebFetch WebSearch`. `--mcp-config`·`--permission-prompt-tool`·`--chrome` 없음.
- 사이드 채팅 시스템 프롬프트(추가) 문구 그대로: `지금은 방 대화에서 갈라진 옆 대화다. 읽기만 할 수 있다. 사용자가 고른 글에 대해 묻는다.`
- 서버로 아무것도 보내지 않는다(사이드 채팅). 디스크에 사이드 채팅 내용을 저장하지 않는다(Claude 세션 파일은 Claude 가 쓰는 대로 둔다).
- 테스트는 실제 `~/.baton`·`server/data`·4310 서버·`~/Applications`·실제 `~/.claude.json` 을 건드리지 않는다. 맥 빌드 확인은 `DEST_DIR=<스크래치> npm run mac`.
- 커밋 메시지 `feat: …`/`fix: …` 한국어, Co-Authored-By 트레일러·AI 표시 없음. 커밋·푸시는 사용자 승인 뒤.
- 검증 명령: `npm test -w @baton/app`, `npm run test:mac`, 타입 검사 `swiftc -typecheck -swift-version 6 -parse-as-library -target arm64-apple-macos14.0 -module-name Baton $(find mac/Sources/BatonKit mac/Sources/Baton -name '*.swift')`, 캡처 `BATON_HOME=$(mktemp -d) BATON_SCREENSHOT=<폴더> "<앱>/Contents/MacOS/Baton"`.

## Review Focus

1. 방에 Claude 답이 아직 없어 `claudeSessionId` 가 없을 때 첫 질문 → `--resume` 없이 새로 시작하고 원본 받기를 부르지 않는다 (Task 1 테스트 `first ask without room session`).
2. 첫 질문을 [중단]해 사이드 세션 id 를 못 받았을 때 다음 질문 → 다시 방 세션에서 `--fork-session` 으로 갈라진다 (Task 1 테스트 `stop before session falls back to fork`).
3. 사이드 채팅을 새로 연 뒤 늦게 도착한 앞 `sideId` 의 `side:event`·`side:done` → 화면에 섞이지 않는다 (Task 3 `AppModel.handle` 의 `sideId` 비교, Task 3 수동 확인 단계).
4. 링크·`@shared/…` 언급이 든 문단을 `NSTextView` 로 바꾼 뒤에도 눌러서 열린다(공유 파일은 미리보기 창) (Task 4 수동 확인 단계).
5. 한 문단 안에서 고른 글이 공백·줄바꿈뿐 → 메뉴가 뜨지 않는다 (Task 2 테스트 `QuoteText.selection` 빈 값).

---

### Task 1: 코어 — 사이드 채팅 실행

**Files:**
- Modify: `app/main/runner/claude.js` (`tools` 옵션)
- Modify: `app/main/runner/sync.js` (`writeAtomic` export)
- Create: `app/main/sideChat.js`
- Modify: `app/main/service.js` (명령 `sideAsk`·`sideStop` 연결)
- Test: `app/test/claude.test.js`, `app/test/sideChat.test.js`(새)

**Interfaces:**
- Produces:
  - `runClaude({..., tools?: string[]})` — `tools` 가 비어 있지 않으면 `--tools <쉼표로 이은 값>` 을 붙이고 `--chrome` 을 뺀다.
  - `sidePrompt(quote: string|undefined, text: string) -> string` — quote 가 있으면 줄마다 `> `(빈 줄은 `>`, Task 2 `QuoteText.block` 과 같은 규칙)를 붙인 인용 + 빈 줄 + text, 없으면 text.
  - `createSideChats({emit, getHttp, roomDirOf, isRunning, stateOf, modelOf, claudeBin?}) -> {ask, stop}`
    - `emit(channel, payload)` — `'side:event' {roomId, sideId, event}`, `'side:done' {roomId, sideId, ok: boolean, error?: string}`
    - `getHttp() -> {getTranscript(roomId): Promise<string|null>}`, `roomDirOf(roomId) -> string`, `isRunning(roomId) -> boolean`, `stateOf(roomId) -> Promise<RoomState>`(`state.room.claudeSessionId`), `modelOf(roomId, state) -> {model?, effort?}`
    - `ask({roomId, sideId, text, quote?}) -> Promise<{started: true}>` — 바로 돌려주고 실행은 뒤에서. 같은 방에 다른 `sideId` 가 돌면 그걸 멈추고 버린다. 같은 `sideId` 가 이미 돌면 `Error('BUSY')`.
    - `stop({roomId, sideId}) -> {stopped: boolean}`
  - `side:done` 의 `error`: `TRANSCRIPT_FAILED`(원본 받기 실패) · `CANCELED`(중단) · 그 밖은 `runClaude` 오류 코드(`USAGE_LIMIT`·`CLAUDE_ERROR` 등) 그대로.
  - service 명령: `sideAsk(a) -> ask(a)`, `sideStop(a) -> stop(a)`. `modelOf` 는 방 실행과 같은 `effectiveModel(config, roomId, state.room)`, `isRunning` 은 기존 `runningRooms.has`.

- [ ] **Step 1: 실패하는 테스트 작성**

`claude.test.js`:
- `tools option replaces chrome`: `runClaude({..., tools: ['Read','Grep']})` 의 기록 argv 에 `--tools`·`Read,Grep` 가 이어서 있고 `--chrome` 이 없다. `tools` 없을 때는 `--chrome` 이 있다(기존 동작).

`sideChat.test.js` (가짜 claude: `CLAUDE_BIN=fake-claude.mjs`, `FAKE_RECORD`, `FAKE_STREAM=stream-ok.jsonl`, `BATON_HOME`·`CLAUDE_CONFIG_DIR` 는 임시 폴더):
- `first ask forks room session`: 상태 `claudeSessionId: 'room-s'`, getTranscript 가 `'T'` → argv 에 `--resume room-s --fork-session`, `--tools Read,Grep,Glob,WebFetch,WebSearch`, `--allowedTools WebFetch WebSearch`, `--append-system-prompt` 에 Global Constraints 문구; `--mcp-config`·`--chrome` 없음; cwd = `roomDirOf(5)`; 방 폴더의 그 세션 원본 파일 내용이 `'T'`; stdin 이 `'> 고른 글\n\n질문'`; emit 순서 `side:event`… 뒤 `side:done {ok: true}`.
- `follow-up resumes side session`: 두 번째 ask(같은 sideId) argv 에 `--resume <첫 실행 결과 세션 id>`, `--fork-session` 없음, getTranscript 안 부름, stdin 에 인용 없음.
- `first ask without room session`: `claudeSessionId` 없음 → `--resume` 없음, getTranscript 안 부름.
- `room run on this mac skips transcript download`: `isRunning` true → getTranscript 안 부름, `--resume room-s --fork-session` 은 그대로.
- `transcript failure reports TRANSCRIPT_FAILED`: getTranscript 가 던짐 → claude 실행 없음, `side:done {ok: false, error: 'TRANSCRIPT_FAILED'}`.
- `new sideId stops previous`: `FAKE_SLEEP_MS=2000` 으로 A 를 돌리는 중 B ask → A 는 `side:done {ok:false, error:'CANCELED'}`, B 는 새로 `--fork-session` 으로 실행.
- `stop before session falls back to fork`: 출력 전 stop → `CANCELED`; 다음 ask(같은 sideId) argv 에 다시 `--resume room-s --fork-session`.
- `sidePrompt`: 여러 줄 인용 `'a\nb'` → `'> a\n> b\n\n질문'`, 빈 줄 `'a\n\nb'` → `'> a\n>\n> b\n\n질문'`; quote 없으면 `'질문'`.

- [ ] **Step 2: 실패 확인**

Run: `npm test -w @baton/app`
Expected: 새 테스트만 FAIL(`createSideChats` 없음, `--tools` 없음)

- [ ] **Step 3: 구현**

`runClaude` 에 `tools` 옵션. `sync.js` 의 `writeAtomic` 를 export 하고 원본은 `writeAtomic(transcriptPath({cwd: roomDir, sessionId}), text)` 로 쓴다. `sideChat.js` 는 방마다 `{sideId, sessionId, abort: AbortController|null}` 를 `Map` 에 둔다. 실행 성공 시 결과 `sessionId` 를, 실패 시 `err.sessionId` 가 있으면 그것을 사이드 세션으로 기억한다. 중단은 `abort.signal.aborted` 로 판단해 `CANCELED`. service 에 명령 두 개를 더한다.

- [ ] **Step 4: 통과 확인**

Run: `npm test -w @baton/app`
Expected: 전부 PASS (기존 283 + 새 테스트)

- [ ] **Step 5: 커밋(사용자 승인 뒤)**

```bash
git add app/main/runner/claude.js app/main/runner/sync.js app/main/sideChat.js app/main/service.js app/test/claude.test.js app/test/sideChat.test.js
git commit -m "feat: 사이드 채팅 실행(방 세션을 갈라 읽기 전용으로 묻기)"
```

### Task 2: BatonKit — 인용 글 규칙 + 입력창 인용

**Files:**
- Create: `mac/Sources/BatonKit/QuoteText.swift`
- Modify: `mac/Sources/Baton/Views/Room/ComposerModel.swift` (`quote(_:)`)
- Test: `mac/Tests/BatonKitTests/QuoteTextTests.swift`(새)

**Interfaces:**
- Produces:
  - `QuoteText.selection(_ raw: String) -> String?` — 앞뒤 공백·줄바꿈을 자른 값, 비면 nil.
  - `QuoteText.block(_ s: String) -> String` — 줄마다 `> ` (빈 줄은 `>`).
  - `QuoteText.insert(_ quote: String, into text: String) -> (text: String, caret: Int)` — 빈 입력창: `block + "\n\n"`, 글이 있으면: 끝 공백 줄을 정리한 `text + "\n\n" + block + "\n\n"`. caret 은 결과 끝(UTF-16).
  - `QuoteText.preview(_ s: String) -> String` — 사이드 채팅 칸 머리의 고른 글(세 줄까지, 넘치면 셋째 줄 끝에 `…`).
  - `ComposerModel.quote(_ selected: String)` — `insert` 결과로 글·캐럿을 바꾸고(`setText` 와 같은 갱신 + 캐럿), 모드가 `.human` 이면 `setMode(.claude)`, `focusSerial += 1`.

- [ ] **Step 1: 실패하는 테스트 작성** (`QuoteTextTests`)

```swift
#expect(QuoteText.selection("  \n ") == nil)
#expect(QuoteText.selection("  원인은 x \n") == "원인은 x")
#expect(QuoteText.block("a\n\nb") == "> a\n>\n> b")
let r = QuoteText.insert("a", into: "")
#expect(r.text == "> a\n\n" && r.caret == 5)
#expect(QuoteText.insert("a", into: "질문\n\n").text == "질문\n\n> a\n\n")
#expect(QuoteText.insert("a\nb", into: "x").text == "x\n\n> a\n> b\n\n")
#expect(QuoteText.preview("1\n2\n3\n4") == "1\n2\n3…")
```

- [ ] **Step 2: 실패 확인** — Run: `npm run test:mac` / Expected: `QuoteText` 없음으로 빌드 실패

- [ ] **Step 3: 구현** — `QuoteText` 는 `public enum`. `ComposerModel.quote` 는 위 규칙대로.

- [ ] **Step 4: 통과 확인** — Run: `npm run test:mac` / Expected: 전부 PASS. 타입 검사 명령 통과.

- [ ] **Step 5: 커밋(사용자 승인 뒤)** — `git commit -m "feat: 입력창 인용 넣기 규칙"`

### Task 3: 맥 — 사이드 채팅 모델과 오른쪽 칸

**Files:**
- Create: `mac/Sources/Baton/Views/Room/SideChatModel.swift`
- Create: `mac/Sources/Baton/Views/Room/SideChatPanel.swift`
- Modify: `mac/Sources/Baton/AppModel.swift` (방별 사이드 채팅 보관, `side:event`·`side:done` 처리)
- Modify: `mac/Sources/Baton/Views/Room/RoomModel.swift` (`sideParts` 정적 함수, `openSideChat`)
- Modify: `mac/Sources/Baton/Views/Room/RoomView.swift` (탭 `side`)
- Modify: `mac/Sources/Baton/Capture.swift` (장면 `sideChat`)

**Interfaces:**
- Consumes: Task 1 명령 `sideAsk {roomId, sideId, text, quote?}`·`sideStop {roomId, sideId}`, 알림 `side:event`·`side:done`. Task 2 `QuoteText.preview`.
- Produces:
  - `@Observable final class SideChatModel` — `roomId: Int`, `sideId: String`(UUID), `quote: String`, `turns: [SideTurn]`, `running: Bool`, `error: String?`, `draft: String`; `send(_ text: String)`(첫 질문에만 quote 실음), `stop()`, `retry()`(마지막 질문 다시, TRANSCRIPT_FAILED 일 때), `ingest(event: JSON)`, `finish(ok: Bool, error: String?)`.
  - `struct SideTurn: Identifiable` — `question: String`, `events: [ParsedEvent]`, `startedAt: Double`, `status`(`running`·`done`·`canceled`·`failed`).
  - `AppModel.sideChats: [Int: SideChatModel]` — 방 모델 기억(6개)과 따로. 방을 나가거나 삭제해 `forgetRoom(id)` 가 불리면 그 방 사이드 채팅도 `stop()` 후 지운다. `AppModel.handle` 에서 `side:event`·`side:done` 은 `sideChats[roomId]?.sideId == payload.sideId` 일 때만 넘긴다.
  - `RoomModel.openSideChat(quote: String)` — 새 `SideChatModel` 로 바꾸고(앞 것이 돌면 `stop()`), `previousTab = tab`, `tab = "side"`.
  - `RoomModel.closeSidePanel()` — `tab = previousTab`(사이드 채팅은 남김).
  - `RoomModel.sideParts(_ events: [ParsedEvent], running: Bool) -> [ClaudePart]` — `claudeBlocks` 의 서브에이전트 묶기·생각 초 붙이기와 같은 규칙(구간·공지·시각화 붙이기 없음). `RunProgress.groupByParent`·`agentTitle`·`thinkingSeconds`·`finishedToolIds` 를 그대로 쓴다.
  - `RoomView.tabs` 는 그대로 두고, `app.sideChats[roomId]` 가 있으면 탭 줄 끝에 `("side", "사이드 채팅")` 을 더한다. `case "side": SideChatPanel(model: model, side: …)`.

화면(설계 2.3): 머리 `사이드 채팅` + ✕(`closeSidePanel`), 고른 글(`QuoteText.preview`, 왼쪽 세로줄), 턴마다 내 질문(사람 말풍선 모양) + 답(`ClaudePartView` 로 `sideParts`), 도는 동안 `ProgressLineView(line: ProgressLine(label:detail:since:))`(`RunProgress.step`) + [중단], 끝 상태 `중단함`/오류 문구(`Format.errorText`, `TRANSCRIPT_FAILED` 는 `방 대화를 받지 못했어요` + [다시 시도]), 아래 입력칸(Enter 보내기, 도는 동안 막힘, 실패 시 질문을 입력칸에 되돌림) + `읽기만 · 이 맥에만 남아요`. 새로 열면 입력칸에 포커스.

- [ ] **Step 1: 구현** — 위 인터페이스대로. `ClaudePartView` 는 `model: RoomModel` 을 받으므로 지금 방 모델을 넘긴다. 사이드 답의 `ParsedEvent` 는 `ParsedEvent(id: 순번, body: 이벤트 JSON 문자열, at: 받은 시각 ms)` 로 만든다.
- [ ] **Step 2: 타입 검사·테스트** — 타입 검사 명령 통과, `npm run test:mac` PASS.
- [ ] **Step 3: 캡처** — `Capture.swift` 에 장면 `sideChat`(고른 글 + 끝난 턴 하나 + 도는 턴 하나, 이벤트는 기존 픽스처 `stream-ok.jsonl` 줄 재사용). `DEST_DIR=<스크래치> npm run mac` 후 캡처를 돌려 장면을 눈으로 확인.
- [ ] **Step 4: 수동 확인(스크래치 빌드, 테스트 서버)** — 질문 → 답 흐름, 이어 묻기, [중단], ✕ → 원래 탭 → [사이드 채팅] 탭으로 다시 열기, 방을 떠났다 돌아오기, 새 사이드 채팅을 연 직후 앞 답의 늦은 이벤트가 섞이지 않음(Review Focus 3).
- [ ] **Step 5: 커밋(사용자 승인 뒤)** — `git commit -m "feat: 오른쪽 칸 사이드 채팅"`

### Task 4: 맥 — 고를 수 있는 문단과 고르기 메뉴

**Files:**
- Create: `mac/Sources/Baton/Views/Room/SelectableText.swift`
- Modify: `mac/Sources/Baton/Views/Room/MarkdownView.swift`
- Modify: `mac/Sources/Baton/Capture.swift` (장면 `selectionMenu`)

**Interfaces:**
- Consumes: Task 2 `QuoteText.selection`, `ComposerModel.quote(_:)`; Task 3 `RoomModel.openSideChat(quote:)`.
- Produces:
  - `MarkdownStyle.ns(_ source: AttributedString, size: CGFloat, weight: Fonts.Weight, color: NSColor, sizeOverride: CGFloat? = nil, lineSpacing: CGFloat) -> NSAttributedString` — `apply` 와 같은 규칙을 AppKit 속성으로(글꼴은 `NSFont(name: weight.psName, size:)`, 없으면 시스템 글꼴; 코드 `monospacedSystemFont(ofSize: base - 1)` + 배경 카드색; 링크 색·밑줄, `.link` 속성 유지).
  - `struct SelectableText: NSViewRepresentable` — `text: NSAttributedString`, `onOpen: (URL) -> Void`, `onPick: ((String) -> Void)?`(nil 이면 메뉴 없음). 편집 불가·고르기 가능·배경 투명·여백 0, 폭은 제안 폭, 높이는 `sizeThatFits` 에서 레이아웃 매니저로 잰 높이. 링크 누르기 → `onOpen`.
  - 고르기 메뉴: 마우스를 뗀 뒤 고른 범위가 있고 `QuoteText.selection` 이 nil 이 아니면, 고른 글 범위의 화면 사각형(`firstRect`→뷰 좌표) 위쪽에 `NSPopover`(behavior `.transient`) 로 버튼 [인용]·[사이드 채팅에서 질문]. 고르기 풀림·ESC·스크롤·다른 곳 누르기에 닫는다.
  - `MarkdownView` — 환경의 `RoomModel` 이 있을 때만 문단·목록 항목·인용문·제목을 `SelectableText` 로 그린다(`onPick` 은 [인용] = `room.composer.quote`, [사이드 채팅에서 질문] = `room.openSideChat(quote:)`). 방 모델이 없을 때(미리보기 창)와 코드·표는 지금 그대로. 링크는 `SharedMention.path(from:)` 가 있으면 `room.openPreview`, 아니면 `MacActions.openURL`.
  - 사람 메시지는 `MarkdownView` 를 쓰더라도 메뉴를 띄우지 않는다: `MarkdownView(blocks:, pickable: Bool = false)` 를 더하고 Claude 답(`ClaudePartView` 의 `.text`)에서만 `pickable: true`.

- [ ] **Step 1: 구현** — 위 인터페이스대로. 줄 간격은 지금 `lineSpacing`(제목 4, 그 밖 5) 와 같게.
- [ ] **Step 2: 타입 검사·테스트** — 타입 검사 통과, `npm run test:mac` PASS.
- [ ] **Step 3: 모양 대조** — 바꾸기 전 빌드와 바꾼 빌드로 캡처 21장을 각각 찍어 답 화면 장면(`room`·`codeCard`·`top` 등)을 나란히 비교한다. 글꼴·굵기·줄 간격·링크 색이 다르면 고친다. 장면 `selectionMenu`(첫 Claude 문단의 일부를 골라 메뉴를 띄운 상태) 추가 후 확인.
- [ ] **Step 4: 수동 확인(스크래치 빌드)** — 문단 일부 고르기 → [인용] → 입력창 `> …` + 커서 + [Claude] 모드; [사이드 채팅에서 질문] → 칸 열림; ⌘C; 링크·`@shared/…` 누르기(Review Focus 4); 두 문단에 걸친 고르기는 메뉴 없음; 스크롤 성능(긴 방 `이슈분석테스트` 열기·스크롤이 지금보다 느려지지 않는지).
- [ ] **Step 5: 커밋(사용자 승인 뒤)** — `git commit -m "feat: 답 글 고르기 메뉴(인용·사이드 채팅)"`

### Task 5: 문서

**Files:**
- Modify: `docs/2026-11-26-claude-rooms-design.md` (결정 표에 52)
- Modify: `docs/user-guide.md` (인용·사이드 채팅 사용법)

- [ ] **Step 1:** 결정 52 한 줄: 답 글 고르기 메뉴([인용]·[사이드 채팅에서 질문]), 사이드 채팅은 오른쪽 칸·읽기만·앱 켜진 동안만·`--fork-session`, 상세 `2026-12-01-quote-sidechat-design.md`.
- [ ] **Step 2:** 사용 안내에 두 기능 짧게(무엇을 누르면 무엇이 되는지, 사이드 채팅은 남에게 안 보이고 앱을 끄면 사라짐).
- [ ] **Step 3: 커밋(사용자 승인 뒤)** — `git commit -m "docs: 인용·사이드 채팅 결정과 사용 안내"`

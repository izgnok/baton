# 방 목록 사이드바 · 답 안 시각화 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 방 목록을 계정별 고정·카테고리가 있는 왼쪽 사이드바로 바꾸고, Claude 답 안에 `outputs/` 시각화·이미지를 조작 가능한 카드로 띄운다.

**Architecture:** 서버에 사람별 표 두 개(`room_categories`·`room_places`)와 메시지 5개를 더하고, 코어는 중계만 한다. 맥은 순수 계산(`SidebarLayout`·`VisualLine`)을 BatonKit 에 두고 테스트로 고정한 뒤 SwiftUI 화면(사이드바·홈·카드·웹뷰)을 얹는다.

**Tech Stack:** Node 24(`node:sqlite`, `node:test`), SwiftUI + AppKit + WebKit(swiftc 직접 빌드, Swift Testing), 외부 의존성 추가 없음.

**Spec:** `docs/2026-11-30-sidebar-visuals-design.md` (결정 V1~V8). 기존 설계 결정 46·47.

## Global Constraints

- 새 의존성(npm·Swift 패키지) 추가 금지. 맥은 `npm run mac`(swiftc) 로만 빌드한다.
- 주석·화면 문구는 한국어. 화면 문구는 설계 문서 그대로: `고정됨`·`분류 안 됨`·`카테고리 추가`·`새 방 만들기`·`초대 코드로 참가`·`크게 보기`·`Finder 에서 보기`·`불러오는 중`.
- 카테고리 이름: 공백 정리 후 1~40자(기존 `text()` 검사 재사용, 넘치면 `INVALID_INPUT`).
- 시각화 카드 확장자: `html`·`htm`·`svg`·`png`·`jpg`·`jpeg`·`gif`·`webp`. 카드 높이 120~480.
- 시각화 웹뷰 허용 호스트: `cdnjs.cloudflare.com`·`cdn.jsdelivr.net`·`unpkg.com` 만. 스크립트 허용은 `outputs/` HTML 에만.
- 테스트는 실제 `~/.baton`·`server/data`·4310 서버·`~/Applications`·실제 `~/.claude.json` 을 건드리지 않는다. 맥 빌드 확인은 `DEST_DIR=<스크래치> npm run mac`.
- 공개 레포: 회사 이름·주소·계정을 코드·문서·테스트 예시에 넣지 않는다.
- 커밋 메시지 `feat: …`/`fix: …` 한국어, Co-Authored-By 트레일러·AI 표시 없음. 커밋·푸시는 사용자 승인 뒤.
- 검증 명령: `npm test -w @baton/server`, `npm test -w @baton/app`, `npm run test:mac`, 캡처 `BATON_HOME=$(mktemp -d) BATON_SCREENSHOT=<폴더> "<앱>/Contents/MacOS/Baton"`.

## Review Focus

1. 지운 카테고리·남의 카테고리 id 로 `room.place` → `NOT_FOUND`, 지운 카테고리에 있던 방은 분류 안 됨으로 보인다 (Task 1·2 테스트).
2. 방을 나갔다 다시 들어오면 예전 자리가 남지 않고 분류 안 됨에서 시작 (Task 1 테스트).
3. 메시지가 없는 방의 `lastActivityAt` 은 만든 시각 — 분류 안 됨 정렬이 깨지지 않는다 (Task 1 테스트).
4. 다른 맥에서 막 만든 `outputs/` 파일이 아직 내 사본·서버에 없으면 카드가 "불러오는 중"으로 있다가 `shared.changed` 뒤 그려진다 (Task 6 캡처·수동 확인).
5. 미리보기 상한(50MB)을 넘는 `outputs/` 이미지 → 카드가 깨지지 않고 "너무 커서 미리보기를 못 해요" + [Finder 에서 보기] (Task 6, `readShared` 의 `tooBig`).

---

### Task 1: 서버 — 계정별 고정·카테고리 저장

**Files:**
- Modify: `server/src/db.js` (스키마에 표 2개, 설계 2.3 의 SQL 그대로)
- Modify: `server/src/rooms.js` (`listRooms` 확장, 새 함수, `leaveRoom` 정리)
- Test: `server/test/rooms.test.js`

**Interfaces:**
- Produces (rooms.js):
  - `listRooms(db, userId) -> Room[]` — 기존 필드 + `pinned: boolean`, `categoryId: number|null`, `position: number`, `lastActivityAt: number`(그 방 마지막 메시지 `created_at`, 없으면 방 `created_at`)
  - `listCategories(db, userId) -> {id, name, position, collapsed: boolean}[]` (position 오름차순)
  - `createCategory(db, userId, {name}) -> Category` (position = 그 사람 최댓값 + 1, 없으면 1)
  - `updateCategory(db, userId, id, {name?, collapsed?, position?}) -> Category` (남의 것·없음 → `NOT_FOUND`)
  - `deleteCategory(db, userId, id)` (남의 것·없음 → `NOT_FOUND`)
  - `placeRoom(db, userId, roomId, {pinned, categoryId, position})` (멤버 아님 → `FORBIDDEN`, 남의·없는 카테고리 → `NOT_FOUND`, `categoryId` null 허용, UPSERT)
  - `leaveRoom` 이 그 사람의 `room_places` 행을 지운다.

- [ ] **Step 1: 실패하는 테스트 작성** (`server/test/rooms.test.js`)
  - `카테고리: 만들기·이름·접힘·순서, 남의 것은 NOT_FOUND, 이름 검사` — `createCategory` 두 번 → position 1, 2; `updateCategory(…, {name:'개인', collapsed:true, position:0.5})` 반영; 다른 사람이 update/delete → `{message:'NOT_FOUND'}`; 이름 `' '`·41자 → `INVALID_INPUT`.
  - `place: 고정·카테고리·순서가 목록에 실리고, 남의 카테고리는 거절` — `placeRoom(a, room, {pinned:true, categoryId:c1.id, position:2})` 뒤 `listRooms(a)` 의 그 방 `{pinned:true, categoryId:c1.id, position:2}`; b 의 `listRooms` 엔 기본값 `{pinned:false, categoryId:null, position:0}`; b 의 카테고리 id 로 a 가 place → `NOT_FOUND`; 멤버 아닌 방 → `FORBIDDEN`.
  - `카테고리를 지우면 안의 방은 분류 안 됨` — delete 뒤 그 방 `categoryId === null`.
  - `방을 나가면 자리 기록도 지운다` — place → leave → join → `{pinned:false, categoryId:null}`.
  - `lastActivityAt: 메시지 없으면 만든 시각, 있으면 마지막 메시지 시각` — messages 에 `created_at: 5000` 넣은 뒤 5000.
- [ ] **Step 2: 실패 확인** — `node --test server/test/rooms.test.js` → 새 테스트 FAIL(`listCategories is not a function` 등).
- [ ] **Step 3: 구현** — `db.js` 스키마에 표 2개(`CREATE TABLE IF NOT EXISTS`, 기존 DB 도 열 때 생김). `listRooms` 는 `LEFT JOIN room_places p ON p.room_id = r.id AND p.user_id = ?` + 서브쿼리 `COALESCE((SELECT MAX(created_at) FROM messages WHERE room_id = r.id), r.created_at)`. 카테고리 이름은 기존 `text()` 로 검사하고 40자 초과 거절.
- [ ] **Step 4: 통과 확인** — `npm test -w @baton/server` 전부 PASS.
- [ ] **Step 5: 커밋** — `git add server/src/db.js server/src/rooms.js server/test/rooms.test.js && git commit -m "feat: 서버에 계정별 방 고정·카테고리 저장"`

### Task 2: 서버·프로토콜 — 메시지와 같은 사람 다른 연결 알림

**Files:**
- Modify: `shared/protocol.js`, `server/src/ws.js`
- Test: `server/test/server.test.js`

**Interfaces:**
- Consumes: Task 1 함수들.
- Produces (protocol): `CATEGORY_CREATE: 'category.create'`, `CATEGORY_UPDATE: 'category.update'`, `CATEGORY_DELETE: 'category.delete'`, `ROOM_PLACE: 'room.place'`, `PLACES_CHANGED: 'places.changed'`.
- `room.list` 응답에 `categories` 추가: `{ rooms, publicRooms, categories }`.
- 네 메시지 성공 뒤 **같은 사람의 다른 연결에만** `{type: 'places.changed'}`. 요청한 연결에는 보내지 않는다 — 처리기에 요청 소켓을 넘기도록 디스패치를 넓히고(`(u, m, ws)`), `sendUserExcept(userId, ws, payload)` 를 둔다.

- [ ] **Step 1: 실패하는 테스트** (`server/test/server.test.js`) — `고정·카테고리: 같은 사람 다른 연결에만 places.changed, 남에겐 안 감, room.list 에 categories` — 같은 계정으로 연결 둘(A1·A2)·다른 계정 B. A1 `category.create {name:'채용'}` → A2 가 `places.changed` 받음, A1·B 는 안 받음(짧은 타임아웃으로 없음 확인). A1 `room.place` → A2 `places.changed`. A2 `room.list` 의 `categories[0].name === '채용'`, 방의 `categoryId` 일치. B `room.list` 의 `categories` 는 `[]`.
- [ ] **Step 2: 실패 확인** — `node --test --test-name-pattern="고정·카테고리" server/test/server.test.js` → FAIL.
- [ ] **Step 3: 구현** — 위 Interfaces 대로. 입력 숫자는 `Number()` 후 정수 확인, 아니면 기존 `bad()`.
- [ ] **Step 4: 통과 확인** — `npm test -w @baton/server` 전부 PASS.
- [ ] **Step 5: 커밋** — `git commit -m "feat: 방 고정·카테고리 메시지와 내 다른 맥 알림"`

### Task 3: BatonKit — 사이드바 칸 나누기·놓을 자리 계산

**Files:**
- Create: `mac/Sources/BatonKit/SidebarLayout.swift`
- Test: `mac/Tests/BatonKitTests/SidebarLayoutTests.swift`

**Interfaces:**
- Produces:
  ```swift
  public struct SidebarRoom: Sendable, Equatable { public var id: Int; public var name: String; public var pinned: Bool; public var categoryId: Int?; public var position: Double; public var lastActivityAt: Double }
  public struct SidebarCategory: Sendable, Equatable { public var id: Int; public var name: String; public var position: Double; public var collapsed: Bool }
  public enum SidebarSectionKind: Sendable, Equatable { case pinned, category(SidebarCategory), unsorted }
  public struct SidebarSection: Sendable, Equatable { public var kind: SidebarSectionKind; public var rooms: [SidebarRoom] }
  public enum SidebarLayout {
      public static func sections(rooms: [SidebarRoom], categories: [SidebarCategory]) -> [SidebarSection]
      /// before·after 는 놓을 자리 앞뒤 줄의 position(맨 앞이면 before nil, 맨 끝이면 after nil)
      public static func position(between before: Double?, and after: Double?) -> Double
  }
  ```
- 규칙(설계 2.5): 고정됨(position 순) → 카테고리마다(카테고리 position 순, 고정 아닌 그 카테고리 방, position 순) → 분류 안 됨(나머지, lastActivityAt 내림차순). 고정됨이 비면 그 칸을 빼고, 카테고리·분류 안 됨은 비어도 칸을 남긴다. 없는 categoryId 를 가진 방은 분류 안 됨. `position`: 둘 다 있으면 중간, before 만 있으면 before+1, after 만 있으면 after-1, 둘 다 없으면 1.

- [ ] **Step 1: 실패하는 테스트** — `sectionsOrderPinnedCategoriesUnsorted`(고정 2·카테고리 2개·분류 안 됨 2 → 칸 순서와 각 칸 id 순서), `pinnedRoomNotRepeatedInCategory`(고정+categoryId 인 방은 고정됨에만), `emptyPinnedHiddenOthersKept`, `unknownCategoryFallsToUnsorted`, `positionBetween`(`(1,2)→1.5`, `(nil,2)→1`, `(3,nil)→4`, `(nil,nil)→1`).
- [ ] **Step 2: 실패 확인** — `npm run test:mac` → 컴파일 실패(`SidebarLayout` 없음).
- [ ] **Step 3: 구현** — 위 시그니처.
- [ ] **Step 4: 통과 확인** — `npm run test:mac` PASS.
- [ ] **Step 5: 커밋** — `git commit -m "feat: 사이드바 칸 나누기·순서 계산(BatonKit)"`

### Task 4: 맥 — 사이드바·홈 화면

**Files:**
- Create: `mac/Sources/Baton/Views/Sidebar.swift`, `mac/Sources/Baton/Views/HomeView.swift`
- Delete: `mac/Sources/Baton/Views/RoomListView.swift` (홈·사이드바로 나눠 옮김; `RoomItem`·`claudeCard`·`planName`·공개 방 목록·로그아웃·업데이트 확인은 HomeView, 방 만들기·초대 코드 시트는 Sidebar)
- Modify: `mac/Sources/Baton/App.swift`(`ContentView` 배치·⌘\ 메뉴), `mac/Sources/Baton/AppModel.swift`(`sidebarOpen`, `places.changed` → `roomsVersion += 1`), `mac/Sources/Baton/Views/Room/RoomView.swift`(머리줄 "← 목록" → 사이드바 버튼), `app/main/service.js`(중계 `createCategory`·`updateCategory`·`deleteCategory`·`placeRoom`), `app/main/capture.js`(장면)
- Test: `app/test/service.test.js`(중계 한 건), 캡처

**Interfaces:**
- Consumes: Task 2 메시지, Task 3 `SidebarLayout`.
- 코어 처리기 이름(맥 `app.call`): `listRooms`(기존, 응답에 `categories`), `createCategory {name}`, `updateCategory {id, name?, collapsed?, position?}`, `deleteCategory {id}`(코어가 서버로 보낼 때 `categoryId: id` 로 바꾼다 — 서버 메시지의 `id` 는 요청 번호), `placeRoom {roomId, pinned, categoryId, position}`.
- `AppModel.sidebarOpen: Bool` — `UserDefaults` 키 `sidebarOpen`(기본 true). 메뉴는 `BatonApp.commands` 에 `CommandGroup(after: .sidebar) { Button("사이드바 보기·숨기기") { app.sidebarOpen.toggle() }.keyboardShortcut("\\", modifiers: .command) }`.
- 배치: `ContentView` 의 `.rooms`·`.room` 는 `HStack(spacing: 0) { if app.sidebarOpen { Sidebar(app:).frame(width: 260); 구분선 }; 오른쪽 }`. `.rooms` 오른쪽 = `HomeView`.

- [ ] **Step 1: 코어 중계 테스트** (`app/test/service.test.js`) — `placeRoom·카테고리 처리기는 서버 메시지로 그대로 보낸다`: 가짜 client 의 `request` 기록이 `['category.create', {name:'채용'}]`, `['room.place', {roomId:3, pinned:true, categoryId:null, position:1}]`.
- [ ] **Step 2: 실패 확인** → `node --test app/test/service.test.js` FAIL.
- [ ] **Step 3: 코어 구현** — service.js 의 기존 `renameRoom: (a) => req(MSG.ROOM_RENAME, a)` 패턴. `places.changed` 는 이미 `rooms:event` 로 전달됨(service.js:178) — 맥에서 받기만.
- [ ] **Step 4: 사이드바 구현** (`Sidebar.swift`) — 설계 2.1·2.2. 칸 제목(고정됨은 비면 숨김), 카테고리 제목 ▸/▾(누르면 `updateCategory collapsed`), 방 줄(지금 방 강조, 누르면 `app.openRoom`), 우클릭 메뉴(고정·고정 해제 — 고정 해제는 `categoryId` 를 그대로 보내 원래 카테고리로 돌아가게 / 카테고리로 옮기기 ▸ / 이름 바꾸기(방장만, 기존 `renameRoom`) / 나가기(기존 확인 흐름)), 카테고리 제목 우클릭(이름 바꾸기 `FormSheet`, 삭제 `ConfirmSheet`), [카테고리 추가](`FormSheet` → `createCategory`), 위쪽 [새 방 만들기]·[초대 코드로 참가](기존 시트 이동). 드래그: 방 줄 `.draggable("room:\(id)")`, 칸 제목·방 줄 `.dropDestination(for: String.self)` → 놓인 칸과 앞뒤 줄로 `SidebarLayout.position(between:and:)` → `placeRoom`(분류 안 됨으로 놓으면 `categoryId: nil, pinned: false`, 순서는 그대로 0), 카테고리 제목끼리 드래그는 `updateCategory position`. 바꾼 뒤 `roomsVersion += 1` 로 다시 읽는다.
- [ ] **Step 5: 홈·머리줄** — `HomeView` = 기존 RoomListView 의 사용량 카드·참가할 수 있는 방·업데이트 확인·로그아웃. `RoomView` 머리줄 왼쪽은 사이드바 버튼(`sidebar.left` 아이콘, 도움말 "사이드바 보기·숨기기 ⌘\").
- [ ] **Step 6: 캡처 장면** (`app/main/capture.js`) — 가짜 데이터에 카테고리 2개(하나 접힘)·고정 1개를 넣고, 기존 `02-rooms`(이제 홈+사이드바)·`03-room-chat`(사이드바 열린 방)에 그대로 찍히게. 장면 수는 늘리지 않는다.
- [ ] **Step 7: 확인** — `npm test -w @baton/app`, `npm run test:mac` PASS. `DEST_DIR=<스크래치>/app npm run mac` 후 캡처 21장 생성, `02-rooms.png`·`03-room-chat.png` 를 열어 사이드바(고정됨·카테고리 ▾/▸·분류 안 됨·카테고리 추가)와 홈이 보이는지 눈으로 확인.
- [ ] **Step 8: 커밋** — `git commit -m "feat: 방 목록을 사이드바로(고정·카테고리·드래그), 방 안 고른 화면은 홈"`

### Task 5: BatonKit — 카드로 그릴 줄 판별

**Files:**
- Create: `mac/Sources/BatonKit/VisualLine.swift`
- Test: `mac/Tests/BatonKitTests/VisualLineTests.swift`

**Interfaces:**
- Produces:
  ```swift
  public enum VisualKind: Sendable, Equatable { case html, image }
  public enum VisualLine {
      /// 문단 글 전체가 `@outputs/<경로>` 하나(앞뒤 공백 허용)이고 확장자가 카드 대상이면 (경로 "outputs/…", 종류)
      public static func match(_ paragraph: String) -> (path: String, kind: VisualKind)?
  }
  ```
- `html`·`htm`·`svg` → `.html`(svg 도 웹뷰로), `png`·`jpg`·`jpeg`·`gif`·`webp` → `.image`. 대소문자 무시. `@shared/outputs/…` 형태(자동완성이 넣는 것)도 `outputs/…` 로 받는다(`SharedMention` 규칙과 같게).

- [ ] **Step 1: 실패하는 테스트** — `matchWholeLineOnly`: `"@outputs/chart.html"` → `("outputs/chart.html", .html)`; `"  @outputs/a/b.PNG "` → `("outputs/a/b.PNG", .image)`; `"@outputs/x.svg"` → `.html`; `"여기 @outputs/chart.html 봐"` → nil; `"@outputs/data.csv"` → nil; `"@inputs/a.png"` → nil; `"@shared/outputs/c.html"` → `("outputs/c.html", .html)`.
- [ ] **Step 2: 실패 확인** — `npm run test:mac` 컴파일 실패.
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인** — `npm run test:mac` PASS.
- [ ] **Step 5: 커밋** — `git commit -m "feat: 답에서 카드로 그릴 @outputs 줄 판별(BatonKit)"`

### Task 6: 맥 — 시각화 카드·웹뷰

**Files:**
- Create: `mac/Sources/Baton/Views/Room/VisualCard.swift` (`VisualCard`, `VisualHTMLView`)
- Modify: `mac/Sources/Baton/Views/Room/MarkdownView.swift`(`.paragraph` 가 `VisualLine.match` 면 카드), `mac/Sources/Baton/Views/Sheets/PreviewWindow.swift`(`outputs/` 의 html·htm·svg 는 `VisualHTMLView`), `mac/Sources/Baton/Views/Room/RoomModel.swift`(카드가 다시 읽을 신호: `sharedVersion` — `shared.changed` 받으면 +1), `app/main/capture.js`(답 안 카드 장면)

**Interfaces:**
- Consumes: Task 5 `VisualLine`, 코어 `readShared {path}` → `{base64}` 또는 `{tooBig, size}`, 기존 `room.openPreview(path)`, 기존 `openShared`(Finder 경로).
- `MarkdownView` 는 방 모델이 필요하므로 `@Environment(RoomModel.self)` 로 받는다(이미 환경에 있으면 그대로, 없으면 `RoomView` 에서 `.environment(model)`).
- `VisualCard(path: String, kind: VisualKind)`:
  - `.task(id: room.sharedVersion)` 로 `readShared` → 이미지면 `NSImage(data:)`, html·svg 면 문자열(UTF-8, svg 는 `<!doctype html><body style="margin:0">…</body>` 로 감쌈).
  - 상태: 불러오는 중(실패·없음 포함 — 다음 `sharedVersion` 때 다시) / 너무 큼(`tooBig` → 문구 `너무 커서 미리보기를 못 해요`) / 이미지 / HTML.
  - 머리줄: 파일 이름 + [크게 보기](`room.openPreview(path)`) + [Finder 에서 보기](기존 `openShared` 후 Finder 표시).
  - 이미지: 비율 유지, 칸 폭·최대 높이 480. HTML: 높이 = 문서 높이(로드 끝나면 `evaluateJavaScript("document.documentElement.scrollHeight")`), 120~480로 자름.
- `VisualHTMLView(html: String, onHeight: (CGFloat) -> Void)` — 설계 3.3 그대로: `allowsContentJavaScript = true`, `WKWebsiteDataStore.nonPersistent()`, 차단 규칙 JSON:
  ```json
  [{"trigger":{"url-filter":"^https?://.*"},"action":{"type":"block"}},
   {"trigger":{"url-filter":"^https://(cdnjs\\.cloudflare\\.com|cdn\\.jsdelivr\\.net|unpkg\\.com)/"},"action":{"type":"ignore-previous-rules"}}]
  ```
  규칙 목록 식별자는 `visual-cdn-only`(기존 `block-network` 와 따로). 규칙이 준비된 뒤 `loadHTMLString(html, baseURL: nil)`. `navigationType != .other` 취소, `WKUIDelegate.createWebViewWith` 는 nil, 스크립트 메시지 처리기 없음.

- [ ] **Step 1: 구현** — 위 Interfaces.
- [ ] **Step 2: 캡처 장면** — `capture.js` 의 가짜 Claude 답 하나에 `@outputs/chart.html`(cdnjs Chart.js 를 쓰는 작은 막대 차트 HTML — 캡처 환경은 네트워크가 없을 수 있으니 차트 아래 고정 글 "매출 추이"도 넣어 빈 카드와 구분) 과 `@outputs/diagram.png` 줄을 넣고, 두 파일을 가짜 공유 폴더에 둔다. 기존 `03-room-chat` 에 보이게.
- [ ] **Step 3: 확인** — `npm run test:mac`, `npm test -w @baton/app` PASS. 임시 빌드 캡처에서 `03-room-chat.png` 의 HTML 카드(높이 맞춤·글)·PNG 카드, `-dark` 판 어둡게 확인. 임시 빌드 앱을 직접 띄워 카드의 막대에 마우스를 올려 툴팁이 뜨는지(스크립트 동작) 확인하고, HTML 안 `<a href="https://example.com">` 를 눌러도 이동하지 않는지 확인.
- [ ] **Step 4: 커밋** — `git commit -m "feat: 답 안 @outputs 시각화·이미지 카드(스크립트 허용, CDN 만 접속)"`

### Task 7: 코어 — Claude 안내문에 시각화 만드는 법

**Files:**
- Modify: `app/main/runner/prompt.js` (`buildSystemPrompt` 에 단락)
- Test: `app/test/prompt.test.js`

**Interfaces:**
- 단락 제목 `[시각화]`, 설계 3.4 의 네 항목을 한 줄씩. 레포 유무와 상관없이 항상 넣는다.

- [ ] **Step 1: 실패하는 테스트** — `안내문에 시각화 단락: @outputs 한 줄·CDN 세 곳·밝게어둡게`: 결과에 `'[시각화]'`, `'@outputs/'`, `'cdnjs'`, `'jsdelivr'`, `'unpkg'`, `'prefers-color-scheme'` 포함.
- [ ] **Step 2: 실패 확인** — `node --test app/test/prompt.test.js` FAIL.
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인** — `npm test -w @baton/app` PASS.
- [ ] **Step 5: 커밋** — `git commit -m "feat: Claude 안내문에 시각화 만드는 법"`

### Task 8: 문서·전체 확인

**Files:**
- Modify: `docs/user-guide.md`(사이드바·고정·카테고리·드래그, 답 안 카드, 그림 다이어그램의 방 목록 부분), `README.md`(사용 항목 한 줄), `docs/screens-2026-11-26/*.png`(바뀐 장면만 교체 — 시계 글자만 다른 장면은 되돌린다)

- [ ] **Step 1: 문서 수정.**
- [ ] **Step 2: 전체 확인** — `npm test`(서버·앱) 와 `npm run test:mac` 전부 PASS, 캡처 21장 생성.
- [ ] **Step 3: 커밋** — `git commit -m "docs: 사이드바·답 안 시각화 사용 가이드"`
- [ ] **Step 4: 설치(사용자 승인 뒤)** — `npm run mac` 후 앱 다시 켜기, `curl -s localhost:4310/version` 이 마지막 커밋.

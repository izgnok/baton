# 방 목록 사이드바 · 답 안 시각화 설계

작성 2026-11-30. 기존 설계(`2026-11-26-claude-rooms-design.md`)에 결정 46·47 로 이어 붙인다. 방 목록 전체 화면(`RoomListView`)을 사이드바 + 홈으로 나누고, Claude 답 안에 시각화·이미지를 카드로 띄운다.

## 1. 사용자가 정한 것

| # | 결정 |
|---|---|
| V1 | 방 목록은 **왼쪽 사이드바**. 머리줄 버튼과 ⌘\ 로 열고 닫는다. 방 화면의 "← 목록"은 없앤다 |
| V2 | 사이드바: 내가 참여한 방, [새 방 만들기]·[초대 코드로 참가], **고정됨**, 카테고리들, **분류 안 됨**, [카테고리 추가] |
| V3 | 홈(방을 고르지 않은 오른쪽 화면): Claude 사용량, 참가할 수 있는 방, 업데이트 확인, 로그아웃 |
| V4 | 고정·카테고리는 **서버에 계정별**로 저장한다. 내 맥 여러 대에서 같게 보이고 다른 사람에게는 안 보인다 |
| V5 | 카테고리는 **한 단계 폴더**. 방 하나는 카테고리 하나에만. 이름 바꾸기·삭제(안의 방은 분류 안 됨으로)·접힘 기억 |
| V6 | 순서: 고정됨·카테고리 안은 **드래그 순서**, 분류 안 됨은 **최근 대화 순** |
| V7 | Claude 가 `outputs/` 에 HTML·SVG·PNG·JPG·GIF·WebP 를 만들고 답 본문에 `@outputs/이름` 을 한 줄로 적으면 그 자리에 **카드로 그린다**. HTML 은 스크립트가 돌아 조작할 수 있다 |
| V8 | 시각화 HTML 보안: 스크립트 허용, 외부 접속은 cdnjs·jsdelivr·unpkg 받기만, 그 밖의 주소·링크 이동은 막는다. 스크립트 허용은 `outputs/` HTML 에만 — `inputs/` 등 밖에서 올린 HTML 은 지금처럼 스크립트도 막는다 |

## 2. 사이드바

### 2.1 화면

```
┌ 사이드바 260 ─────────┬ 오른쪽 ──────────────────────────┐
│ [+ 새 방] [초대 코드]  │  방을 골랐으면 방 화면            │
│ 고정됨                 │  (머리줄 왼쪽 ☰ = 사이드바 열고닫기)│
│   결제 개선            │                                  │
│ ▾ 채용 플랫폼   (카테고리)│  안 골랐으면 홈:                  │
│   insight 정리         │   Claude 사용량 카드               │
│   VOC 대응             │   참가할 수 있는 방                │
│ ▸ 개인          (접힘)  │   업데이트 확인 · 로그아웃          │
│ 분류 안 됨             │                                  │
│   테스트               │                                  │
│ [카테고리 추가]         │                                  │
└────────────────────────┴──────────────────────────────────┘
```

- 열림 여부는 이 맥에 기억한다(창마다 다를 이유가 없어 앱 설정 하나). 닫혀 있어도 ⌘\ 로 다시 연다.
- 지금 연 방 줄은 강조 바탕. 방 줄은 이름 한 줄(넘치면 …, 툴팁 전체 이름).
- 빈 칸(고정됨이 비었으면)은 제목도 숨긴다. 분류 안 됨은 비어도 드래그 대상이 되도록 제목을 남긴다.
- 지금 `Screen.rooms` / `Screen.room` 전환은 그대로 두고, 둘 다 사이드바 오른쪽에 그린다(`rooms` = 홈).

### 2.2 조작

| 대상 | 우클릭 | 드래그 |
|---|---|---|
| 방 줄 | 고정·고정 해제 / 카테고리로 옮기기 ▸(카테고리 목록 + 분류 안 됨) / 이름 바꾸기(방장만) / 나가기 | 고정됨·카테고리·분류 안 됨 제목이나 그 안의 줄 사이로 놓으면 그 칸·그 자리로. 분류 안 됨 안에서는 순서를 바꾸지 않는다(최근 대화 순) |
| 카테고리 제목 | 이름 바꾸기 / 삭제(확인 시트, 안의 방은 분류 안 됨으로) | 카테고리끼리 순서 바꾸기 |

- 고정된 방은 고정됨 칸에만 보인다(카테고리에 함께 두지 않는다). 고정 해제하면 원래 카테고리로 돌아가도록 카테고리 값은 지우지 않는다.
- [카테고리 추가] → 이름 입력 시트(`FormSheet`) → 맨 아래에 생긴다.
- 드래그는 SwiftUI `draggable`/`dropDestination`(방 id 문자열)으로 한다.

### 2.3 서버 저장

새 표 두 개(사람별):

```sql
CREATE TABLE room_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position REAL NOT NULL,
  collapsed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE room_places (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  category_id INTEGER REFERENCES room_categories(id) ON DELETE SET NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  position REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, room_id)
);
```

- 행이 없는 방 = 분류 안 됨·고정 안 됨. 방을 나가면 그 사람의 `room_places` 행을 지운다.
- `position` 은 실수: 두 줄 사이에 놓으면 앞뒤 값의 중간, 맨 끝이면 마지막 + 1. 칸 전체를 다시 매길 일이 없다.
- 고정됨 순서와 카테고리 안 순서는 같은 `position` 을 쓴다(고정된 방은 고정됨 안의 순서).

### 2.4 프로토콜

| 메시지 | 내용 |
|---|---|
| `room.list` 응답 확장 | 방마다 `pinned`·`categoryId`·`position`·`lastActivityAt`(마지막 메시지 시각, 없으면 만든 시각) + 최상위 `categories: [{id, name, position, collapsed}]` |
| `category.create {name}` | 맨 아래에 만든다 |
| `category.update {categoryId, name?, collapsed?, position?}` | 이름·접힘·순서(`id` 는 요청 번호라 대상은 `categoryId`) |
| `category.delete {categoryId}` | 안의 방은 분류 안 됨(`ON DELETE SET NULL`) |
| `room.place {roomId, pinned, categoryId, position}` | 방 하나의 자리. 남의 카테고리 id 면 `NOT_FOUND` |
| `places.changed` (알림) | 바꾼 사람의 **다른 연결에만** 보낸다 → 그 맥이 `room.list` 를 다시 부른다 |

- 모든 메시지는 로그인한 사람 기준으로만 읽고 쓴다(남의 배치는 읽을 방법이 없다).
- 이름은 공백 정리 후 1~40자(기존 방 이름 검사 재사용).

### 2.5 순서 계산(맥, BatonKit 순수 함수)

`SidebarLayout.sections(rooms, categories) -> [Section]`:
1. 고정됨: `pinned` 인 방, `position` 오름차순
2. 카테고리마다(카테고리 `position` 순): `pinned` 아니고 그 카테고리인 방, `position` 순
3. 분류 안 됨: 나머지, `lastActivityAt` 내림차순
- 놓을 자리 계산 `SidebarLayout.position(between:and:)` 도 여기. 테스트로 고정.

## 3. 답 안 시각화

### 3.1 무엇을 카드로 그리나

- Claude 답 본문(마크다운) 안에서 **한 줄 전체가 `@outputs/<경로>`** 이고 확장자가 `html`·`htm`·`svg`·`png`·`jpg`·`jpeg`·`gif`·`webp` 이면 그 줄을 카드로 바꾼다.
- 문장 중간의 `@outputs/…` 와 다른 확장자는 지금처럼 눌러서 미리보기를 여는 링크.
- 파일은 이 맥의 공유 폴더 사본에서 읽는다. 아직 안 맞춰졌으면(다른 맥에서 막 만든 경우) "불러오는 중" 자리만 두고, `shared.changed` 로 사본이 바뀌면 다시 그린다.

### 3.2 카드

- 폭: 답 칸 폭. 위에 파일 이름 한 줄 + 오른쪽 [크게 보기]·[Finder 에서 보기].
- 이미지(PNG 등): 원래 크기, 칸보다 크면 비율 유지 축소, 최대 높이 480.
- SVG·HTML: 웹뷰. 높이는 문서 높이(`document.documentElement.scrollHeight`)에 맞추되 120~480, 넘치면 카드 안에서 스크롤.
- 웹뷰는 앱 밝게·어둡게를 따른다(`prefers-color-scheme`).
- [크게 보기] = 지금 미리보기 창. `outputs/` HTML 이면 같은 규칙(V8)의 웹뷰로 연다.
- 여러 장이면 줄마다 카드 하나씩.

### 3.3 웹뷰 규칙(V8)

`VisualHTMLView`(새로, `SafeHTMLView` 옆):
- 스크립트 허용(`allowsContentJavaScript = true`).
- 콘텐츠 차단 규칙: 모든 `https?://` 막고, `cdnjs.cloudflare.com`·`cdn.jsdelivr.net`·`unpkg.com` 만 예외(`ignore-previous-rules`). 규칙이 준비된 뒤에 불러온다(지금 `SafeHTMLView` 와 같은 순서).
- 링크 이동·새 창·팝업 막음(`navigationType != .other` 는 취소, `createWebViewWith` 는 nil).
- 앱과 잇는 다리(`WKScriptMessageHandler`) 없음, 파일 접근 없음(`loadHTMLString(_, baseURL: nil)`). HTML 은 파일 하나로 완결해야 한다.
- 비영구 데이터 저장소(`WKWebsiteDataStore.nonPersistent()`) — 쿠키·저장소를 남기지 않는다.

### 3.4 Claude 안내문(시스템 프롬프트)에 넣는 것

`buildSystemPrompt` 에 짧은 단락:
- 차트·도표·조작해 볼 화면은 `outputs/<이름>.html`(또는 svg·png)로 만들고, 답에 `@outputs/<이름>.html` 을 한 줄로 적으면 채팅 안에 바로 보인다.
- HTML 은 파일 하나로(CSS·JS 안에 넣기). 라이브러리는 cdnjs·jsdelivr·unpkg 에서만, 버전을 정확히 적는다. 그 밖의 주소는 막힌다.
- 밝게·어둡게 둘 다(`prefers-color-scheme`). 폭은 칸에 맞게(고정 폭 금지), 높이 480 안쪽이 보기 좋다.
- 그림 생성 모델은 없으니 이미지는 SVG·캔버스·파이썬 차트로 그린다.

## 4. 바꾸는 곳

| 영역 | 파일 |
|---|---|
| 서버 | `server/src/db.js`(표 2개), `server/src/rooms.js`(listRooms 확장·카테고리·place·나가기 정리), `server/src/ws.js`(메시지·`places.changed`), `shared/protocol.js` |
| 코어 | `app/main/service.js`(새 메시지 중계·알림 전달), `app/main/runner/prompt.js`(안내 단락) |
| 맥 | 새 `Views/Sidebar.swift`·`Views/HomeView.swift`(지금 `RoomListView` 를 나눔), `BatonKit/SidebarLayout.swift`, 루트 화면 배치·⌘\ 메뉴, `RoomView` 머리줄, `MarkdownView`(줄 카드), 새 `Views/Room/VisualCard.swift`·`VisualHTMLView`, `BatonKit`(카드 줄 판별 순수 함수) |
| 캡처 | 사이드바 열린 방·홈·카테고리 장면, 답 안 HTML·이미지 카드 장면 |
| 문서 | 기존 설계 결정 46(사이드바)·47(시각화), `user-guide.md`, README 한 줄 |

## 5. 테스트

- 서버: 카테고리 만들기·이름·접힘·순서·삭제(방은 분류 안 됨), place 남의 카테고리 거절, 나가면 배치 삭제, 남의 배치 안 보임, `places.changed` 는 같은 사람 다른 연결에만, `lastActivityAt`.
- 코어: 안내문에 시각화 단락.
- 맥(BatonKit): `SidebarLayout` 칸 나누기·순서·고정 해제 시 카테고리 복귀·`position(between:and:)`, 카드 줄 판별(한 줄 전체·확장자·문장 중간은 아님).
- 화면은 캡처로 확인: 사이드바 열림·닫힘, 카테고리 접힘, 홈, 답 안 HTML(차트 라이브러리 CDN 포함)·PNG 카드, 밝게·어둡게.

## 6. 하지 않는 것

- 안 읽은 메시지 표시·방 검색(필요해지면 따로).
- 카테고리 안의 카테고리, 방 하나를 여러 카테고리에.
- 시각화 HTML 에서 앱·Claude 로 다시 보내는 기능(데스크탑 앱의 `sendPrompt` 같은 것).
- 그림 생성 모델 연결.

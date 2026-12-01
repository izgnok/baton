# 백그라운드 작업: 답 끝남·바로 넣기·중단·상세 — 설계와 구현 계획

작성 2026-11-30. 기존 설계 결정 42(실행 중 끼워 넣기)·43(백그라운드 작업 칸)을 넓힌다. 결정 48 로 기록.

## 1. 지금 문제

- `claude -p` 는 백그라운드 작업(백그라운드 셸·서브에이전트)이 끝날 때까지 프로세스가 끝나지 않는다. 작업이 끝났다는 알림을 받으면 Claude 가 이어서 새 턴을 쓰고 `result` 를 또 낸다.
- Baton 은 첫 `result` 에서 stdin 을 닫고(`app/main/runner/claude.js:95`), 프로세스가 끝날 때 요청을 완료로 올린다. 그래서 백그라운드가 도는 내내 요청이 **실행 중**이고, 그 사이 보낸 메시지는 **대기**, 이어 쓴 답은 **같은 답 안**에 붙는다.
- 백그라운드 작업 칸에는 이름과 지난 시간뿐이라 무엇을 하는지 모르고 멈출 수도 없다.

## 2. 사용자가 정한 것

| # | 결정 |
|---|---|
| B1 | 첫 답(`result`)이 왔는데 백그라운드 작업이 남아 있으면, 요청은 답이 끝난 것처럼 보이고(상태 칩·요청 [중단] 없음 — 12-01 사용자 지적으로 "답 끝남 · 백그라운드 n개" 칩을 뺌) Claude 프로세스와 stdin 은 살려 둔다 |
| B2 | 그동안 보낸 Claude 메시지는 **누가 보냈든** 대기 없이 살아 있는 Claude 에 바로 넣는다(그 Claude 는 처음 요청한 사람의 맥·구독으로 돈다). `/` 명령은 지금처럼 대기 |
| B3 | 백그라운드 작업이 끝나 Claude 가 이어 쓴 내용은 **새 답 블록**("백그라운드 작업 끝남 · 작업 이름")으로 따로 보인다 |
| B4 | 백그라운드 칸의 각 작업에 **[중단]** — 요청한 사람·방장만. Claude Code 제어 요청 `stop_task` 로 멈춘다 |
| B5 | 작업을 누르면 **상세 창**(12-01 결정 50 으로 칸 안 펼치기로 바뀜) — 방 사람 모두. 종류(명령·서브에이전트·기타), 전체 명령/지시문, 상태, 지난 시간, 지금까지의 출력(`get_task_output`, 실행 중인 맥에서 읽음. 셸·Monitor 만 받고 서브에이전트는 "no shell or Monitor task" 오류라 서브에이전트는 요청하지 않고 안내만 — 12-01 실측) |

실측(11-30, 임시 폴더·haiku): `-p --input-format stream-json` 실행 중 stdin 에 `{"type":"control_request","request_id":"…","request":{"subtype":"stop_task","task_id":"…"}}` → `control_response success`, 0.5초 뒤 `task_notification status:"stopped"`. `get_task_output` → `{output, total_bytes, truncated}`.

## 3. 동작

### 3.1 러너(요청한 사람 맥, `app/main/runner/claude.js`)

- 이벤트 `system/background_tasks_changed` 의 `tasks` 중 `ambient` 가 아닌 것을 **살아 있는 백그라운드**로 센다(`ambient` = 아티팩트 실시간 갱신 같은 저절로 붙는 감시. 기다리지 않는다).
- `result` 를 받았을 때:
  - 쓴 글을 다 읽었고(지금 규칙) 살아 있는 백그라운드가 **없으면** stdin 을 닫는다(지금과 같음).
  - 살아 있는 백그라운드가 **있으면** stdin 을 닫지 않고, 그 요청에서 처음이면 `onEvent({type:'rooms_answer_done'})` 을 한 번 낸다.
  - 백그라운드가 다 끝난 뒤 오는 `result` 에서 위 규칙으로 다시 판단한다(그때 닫힘 → 프로세스 끝 → 지금처럼 결과 올리기).
- 백그라운드가 남은 채 일정 시간(30분) 새 이벤트가 없으면 stdin 을 닫는다(멈춘 감시 작업이 프로세스를 영원히 붙잡지 않게).
- 제어 요청 보내기: `runClaude` 가 `onControl(fn)` 으로 `(subtype, payload) => Promise<response>` 를 넘긴다. `request_id` 를 붙여 stdin 에 쓰고, 같은 `request_id` 의 `control_response` 가 오면 풀린다(10초 넘으면 `TIMEOUT`). stdin 이 닫혔으면 `NOT_RUNNING`. `control_response` 줄은 화면으로 넘기지 않는다.

### 3.2 서버

- `messages` 에 `answered_at INTEGER` 칸(마이그레이션: 없으면 `ALTER TABLE`). 러너가 `rooms_answer_done` 이벤트를 올리면 `queue.answered(requestId)` 가 채우고 `message.update` 로 알린다. 상태는 그대로 `running` — 대기열은 계속 막혀 다른 맥이 같은 세션으로 두 번째 Claude 를 띄우지 않는다.
- 새 Claude 요청(`postMessage`)이 들어왔을 때 그 방에 `running` 이면서 `answered_at` 이 있는 요청이 있고 본문이 `/` 로 시작하지 않으면, 바로 `inject` 흐름을 탄다(요청자 확인 없이 — B2). 넣기에 실패하면(지금처럼) 대기로 돌아간다.
- `inject` 의 "내 요청만" 검사는 그대로 두고, 위 자동 넣기는 내부 함수 `injectInto(runningReq, req)` 로 나눠 같이 쓴다.
- 제어 중계:
  - `task.stop {requestId, taskId}` (화면 → 서버): 요청자 또는 방장만(`FORBIDDEN`). `running` 요청이어야(`NOT_RUNNING`). 실행 중인 맥에 `run.control {controlId, requestId, subtype:'stop_task', taskId}` 를 보내고 응답을 기다려 돌려준다.
  - `task.output {requestId, taskId}` (화면 → 서버): 방 멤버면 누구나. 같은 방식으로 `get_task_output`.
  - `run.control_result {controlId, ok, response?, error?}` (맥 → 서버): 기다리던 요청을 푼다. 15초 넘으면 `TIMEOUT`.

### 3.3 코어 중계(`app/main/service.js`)

- `run.control` 을 받으면 그 요청의 `controllers.get(requestId)` 로 제어 요청을 보내고 결과를 `run.control_result` 로 올린다(실행이 없으면 `NOT_RUNNING`).
- 화면 처리기 `stopTask {requestId, taskId}`, `taskOutput {requestId, taskId}` → 서버 메시지 그대로.

### 3.4 화면(맥)

- 요청 상태 줄: `running` 이고 `answeredAt` 이 있으면 상태 칩과 요청 [중단]을 숨긴다(작업별 [중단]은 백그라운드 칸).
- 답 나누기: 그 요청의 이벤트 중 **본 에이전트의** `task_notification`(`owned_by_subagent` 가 아닌 것)이 `rooms_answer_done` 뒤에 오면, 거기서 새 덩어리를 시작한다. 그 덩어리는 같은 말풍선 뒤에 새 Claude 블록으로 그리고, 맨 위에 공지 "백그라운드 작업 끝남 · <작업 이름>"(상태가 `stopped`·`failed` 면 "멈춤"·"실패").
- 백그라운드 칸(`BackgroundPanel`):
  - 진행 중 작업 줄 오른쪽에 [중단](요청자·방장에게만, 누르면 확인 없이 `stopTask`, 응답 올 때까지 "멈추는 중…").
  - 줄을 누르면 **상세 시트**: 제목(작업 이름), 종류("명령"·"서브에이전트"·"기타" — `task_type` 의 `local_bash`·`local_agent`·그 밖), 상태(진행 중·끝남·멈춤·실패), 지난 시간, 전체 설명(명령 원문 또는 서브에이전트 지시문 — 같은 `tool_use_id` 의 도구 입력 `command`·`prompt`), 출력 칸(진행 중이면 열 때와 [새로고침] 때 `taskOutput`, 끝난 작업은 `task_notification.summary`; 실행이 끝나 못 읽으면 "실행 중인 맥에서만 읽을 수 있어요"). 출력은 고정폭 글자, 최대 높이 안에서 스크롤.
  - 이를 위해 `BackgroundTask` 에 `type`·`detail`·`toolUseId`·`status`(running·completed·stopped·failed)·`summary` 를 더한다(`RunEvent` 파싱 보강).

### 3.5 답 안 작업 묶음(B6, 데스크탑 앱처럼)

| # | 결정 |
|---|---|
| B6 | 답 안에서 도구 줄·생각 줄이 **2개 이상 이어지면** 하나의 접히는 묶음으로 보인다. 머리줄: 진행 중이면 움직이는 점 + 지금 단계(예: "명령 실행 중") + 지난 시간 + ⌄, 끝났으면 "작업 n개" + ⌄. 진행 중인 묶음은 펼쳐 두고, 끝난 묶음은 접는다(누르면 펼침). 펼친 안쪽은 지금 도구 줄 그대로. 글(text)·서브에이전트 카드·공지·카드는 묶지 않는다 |

## 4. 하지 않는 것

- 요청이 완전히 끝난 뒤(프로세스 종료 뒤) 작업 출력 보관·보기.
- 백그라운드 작업 재시작.
- 사람 채팅([사람] 모드)은 Claude 에 넣지 않는다(지금처럼).

## 5. 구현 계획

| # | 작업 | 파일 | 확인 |
|---|---|---|---|
| T1 | 러너: 살아 있는 백그라운드 세기, `result` 때 stdin 유지·`rooms_answer_done`, 30분 유휴 닫기, `onControl` 제어 요청·응답 짝 맞추기 | `app/main/runner/claude.js`, `app/test/claude.test.js`(가짜 claude 스크립트로: 백그라운드 남으면 stdin 안 닫힘·answer_done 한 번, 다 끝난 뒤 result 에서 닫힘, ambient 는 안 셈, 제어 응답 짝·TIMEOUT·NOT_RUNNING) | `npm test -w @baton/app` |
| T2 | 서버: `answered_at`·`queue.answered`, 자동 넣기(누구든, `/` 제외), `task.stop`·`task.output`·`run.control`·`run.control_result` 중계·권한·시간 초과, 프로토콜 상수 | `server/src/{db,queue,ws}.js`, `shared/protocol.js`, `server/test/{queue,server}.test.js`(답 끝남 뒤 남의 요청 자동 넣기·`/` 는 대기, 중단 권한 요청자·방장·남 거절, 출력은 멤버 누구나, 15초 TIMEOUT, 서버 재시작 때 answered 요청도 기존 규칙) | `npm test -w @baton/server` |
| T3 | 코어: `run.control` 처리·`controllers` 맵, `rooms_answer_done` 를 RUN_EVENT 로 올리기(turn.js 가 그대로 통과), `stopTask`·`taskOutput` 처리기 | `app/main/service.js`, `app/main/runner/turn.js`, `app/test/service.test.js` | `npm test -w @baton/app` |
| T4 | 맥 순수 계산: `RunEvent` 에 백그라운드 상세(type·detail·toolUseId·status·summary)·`answerDone`·주 에이전트 알림 파싱, `BackgroundTasks.build` 확장, 상태 줄 문구 | `mac/Sources/BatonKit/{RunProgress,BackgroundTasks,…}.swift` + 테스트 | `npm run test:mac` |
| T5 | 맥 화면: 상태 줄 "답 끝남 · 백그라운드 n개", 답 나누기(백그라운드 끝남 블록), 백그라운드 칸 [중단]·상세 시트, 캡처 장면 | `RoomModel.swift`, `MessageViews.swift`, `BackgroundPanel.swift`, 새 `BackgroundTaskSheet.swift`, `app/main/capture.js` | 테스트 + 캡처 눈으로 |
| T6 | 문서: 설계 결정 48, 사용 가이드 | `docs/…` | — |
| T7 | 답 안 작업 묶음(B6): 이어진 도구·생각 줄 묶기 순수 함수(BatonKit) + 접히는 묶음 화면 | `mac/Sources/BatonKit/…`, `MessageViews.swift` | 테스트 + 캡처 |

순서: T1·T2·T4 동시 → T3 → T5·T7 → T6. 사용자가 끝까지 구현·커밋·설치를 맡겼다(11-30).

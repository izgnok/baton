import Foundation
import Observation

// MARK: 서버 메시지 → 화면 값

/// Claude 답 안의 한 조각
indirect enum ClaudePart: Equatable, Sendable {
    case text(key: String, blocks: [MarkdownBlock])
    case tool(key: String, useId: String, name: String, input: JSON)
    /// 생각 블록. 내용은 비어 올 수 있다. seconds 는 걸린 시간
    case thinking(key: String, text: String, seconds: Int?)
    /// 서브에이전트를 띄운 도구 카드. parts 는 그 안에서 한 일
    case agent(key: String, title: String, running: Bool, parts: [ClaudePart])
    case error(String)
    /// 공지 한 줄. 레포를 정했다(rooms_repo_set)·공유하지 못했다(rooms_code_too_big, warn)
    case notice(key: String, text: String, warn: Bool)
    /// 답 안 시각화 카드(`@outputs/…` 줄이 없어도 이 답에서 outputs 에 쓴 html·이미지)
    case visual(key: String, path: String, kind: VisualKind)

    var id: String {
        switch self {
        case .text(let k, _), .tool(let k, _, _, _), .thinking(let k, _, _), .agent(let k, _, _, _), .notice(let k, _, _), .visual(let k, _, _): k
        case .error(let s): "error:\(s)"
        }
    }
}

/// 방 작업 폴더의 바뀐 코드 카드(rooms_code_changes)
struct CodeResult: Equatable, Identifiable, Sendable {
    struct File: Equatable, Sendable { var status: String; var path: String }
    var id: String
    var name: String
    var files: [File]
    var diff: String
    var truncated: Bool
    var ahead: Int
}

/// 지금 단계 한 줄(실행 중인 요청의 Claude 블록 맨 아래)
struct ProgressLine: Equatable {
    var label: String
    var detail: String
    /// 요청 시각(ms). 지난 시간을 이 값으로 잰다
    var since: Double
}

/// claude_event 한 건을 해석한 결과
struct ParsedEvent: Equatable, Sendable {
    var model: String?
    /// 서브에이전트 안에서 온 이벤트면 그 서브에이전트를 띄운 tool_use id
    var parent: String?
    var parts: [ClaudePart] = []
    var cards: [CodeResult] = []
    var run: [RunEvent] = []
    /// 끼워 넣은 요청이 실행 중인 Claude 에 들어간 표시면 그 요청 id.
    /// claude 가 넣는 즉시 보내는 command_lifecycle(queued, uuid inject-<id>)이 먼저 오고, 없으면 읽은 표시(rooms_inject_read)
    var injectReadId: Int?
    /// 이벤트가 서버에 도착한 시각(ms)
    var at: Double = 0

    init?(id: Int, body: String, at: Double) {
        guard let ev = try? JSON(parsing: Data(body.utf8)) else { return nil }
        self.init(id: id, event: ev, at: at)
    }

    /// 이미 해석한 stream-json 이벤트(사이드 채팅은 코어가 객체로 넘긴다)
    init?(id: Int, event ev: JSON, at: Double) {
        self.at = at
        parent = ev["parent_tool_use_id"]?.string
        run = RunEvent.parse(ev, id: id, at: at)
        switch ev["type"]?.string {
        case "user", "system": break // 도구 결과·서브에이전트 끝남 알림: 진행 상태만 쓰고 그리지 않는다
        case "assistant":
            // Claude Code 가 직접 만든 메시지(API 오류 등, 모델 "<synthetic>")는 그리지 않는다 — 같은 글이 result 오류로 한 번 더 온다
            if ev["message"]?["model"]?.string == "<synthetic>" { break }
            model = ev["message"]?["model"]?.string
            let content = ev["message"]?["content"]
            if let s = content?.string {
                parts.append(.text(key: "\(id):0", blocks: markdownBlocks(s)))
            } else {
                for (i, c) in (content?.array ?? []).enumerated() {
                    switch c["type"]?.string {
                    case "text": parts.append(.text(key: "\(id):\(i)", blocks: markdownBlocks(c["text"]?.string ?? "")))
                    case "thinking": parts.append(.thinking(key: "\(id):\(i)", text: c["thinking"]?.string ?? "", seconds: nil))
                    case "tool_use": parts.append(.tool(key: "\(id):\(i)", useId: c["id"]?.string ?? "", name: c["name"]?.string ?? "", input: c["input"] ?? .null))
                    default: break
                    }
                }
            }
        case "rooms_inject_read":
            injectReadId = ev["injectId"]?.int
        case "command_lifecycle":
            if ev["state"]?.string == "queued", let u = ev["command_uuid"]?.string, u.hasPrefix("inject-") { injectReadId = Int(u.dropFirst(7)) }
        case "rooms_repo_set":
            if let t = ev["text"]?.string, !t.isEmpty { parts.append(.notice(key: "\(id):r", text: t, warn: false)) }
        case "rooms_code_too_big":
            let names = (ev["repos"]?.array ?? []).compactMap(\.string)
            if !names.isEmpty { parts.append(.notice(key: "\(id):tb", text: PanelText.tooBigText(names), warn: true)) }
        case "rooms_fetch_stale":
            let items = (ev["repos"]?.array ?? []).compactMap { r -> (name: String, branch: String)? in
                guard let n = r["name"]?.string, let b = r["branch"]?.string else { return nil }
                return (n, b)
            }
            if !items.isEmpty { parts.append(.notice(key: "\(id):fs", text: PanelText.staleText(items), warn: true)) }
        case "rooms_code_changes":
            for r in ev["results"]?.array ?? [] {
                let files = (r["files"]?.array ?? []).map { CodeResult.File(status: $0["status"]?.string ?? "", path: $0["path"]?.string ?? "") }
                cards.append(CodeResult(
                    id: "\(id):\(r["repoId"]?.int ?? 0)", name: r["name"]?.string ?? "", files: files,
                    diff: r["diff"]?.string ?? "", truncated: r["truncated"]?.bool ?? false, ahead: r["ahead"]?.int ?? 0))
            }
        case "result":
            if ev["is_error"]?.bool == true {
                let text = ev["result"]?.string ?? ""
                parts.append(.error(text.isEmpty ? "Claude 실행 중 오류가 났어요" : text))
            }
        default:
            return nil
        }
    }
}

struct ChatMessage: Identifiable, Equatable, Sendable {
    let id: Int
    let userId: Int?
    let userName: String?
    let kind: String
    /// claude_event 는 해석(event)한 뒤 원문을 들고 있지 않는다(방당 수 MB). 사람 말풍선·요청·공지만 쓴다
    let body: String
    let status: String
    let requestId: Int?
    let error: String?
    let createdAt: Double
    /// claude_request 만: 첫 답이 끝난 시각(없으면 nil). 상태는 그 뒤에도 백그라운드가 끝날 때까지 running
    let answeredAt: Double?
    /// claude_event 만. 마크다운 해석을 한 번만 하려고 미리 해 둔다
    let event: ParsedEvent?

    init?(_ j: JSON) {
        guard let id = j["id"]?.int else { return nil }
        self.id = id
        userId = j["userId"]?.int
        userName = j["userName"]?.string
        kind = j["kind"]?.string ?? ""
        let rawBody = j["body"]?.string ?? ""
        body = kind == "claude_event" ? "" : rawBody
        status = j["status"]?.string ?? ""
        requestId = j["requestId"]?.int
        error = j["error"]?.string
        createdAt = j["createdAt"]?.number ?? 0
        answeredAt = j["answeredAt"]?.number
        event = kind == "claude_event" ? ParsedEvent(id: id, body: rawBody, at: createdAt) : nil
    }

    /// 이벤트는 id 가 같으면 내용도 같다(해석 결과를 깊게 비교하지 않는다. 방을 다시 읽을 때 messages 비교가 무거워진다)
    static func == (a: ChatMessage, b: ChatMessage) -> Bool {
        a.id == b.id && a.userId == b.userId && a.userName == b.userName && a.kind == b.kind && a.body == b.body
            && a.status == b.status && a.requestId == b.requestId && a.error == b.error && a.createdAt == b.createdAt
            && a.answeredAt == b.answeredAt && (a.event == nil) == (b.event == nil)
    }
}

/// 서버 메시지 목록 → ChatMessage. 이벤트 본문 해석·마크다운이 무거워(2,400개에 메인 약 100ms) 메인 밖에서 병렬로 한다
enum MessageBuilder {
    /// id 순으로 정렬해 돌려준다. 호출한 쪽(메인)은 결과만 받아 대입한다
    static func build(_ arr: [JSON]) async -> [ChatMessage] {
        await Task.detached(priority: .userInitiated) { buildSync(arr) }.value
    }

    nonisolated static func buildSync(_ arr: [JSON]) -> [ChatMessage] {
        let chunk = 32
        let chunks = (arr.count + chunk - 1) / chunk
        let slots = Slots(chunks)
        DispatchQueue.concurrentPerform(iterations: chunks) { c in
            slots.set(c, arr[(c * chunk)..<min(arr.count, (c + 1) * chunk)].compactMap(ChatMessage.init))
        }
        return slots.all().sorted { $0.id < $1.id }
    }

    private final class Slots: @unchecked Sendable {
        private let lock = NSLock()
        private var parts: [[ChatMessage]]
        init(_ n: Int) { parts = Array(repeating: [], count: n) }
        func set(_ i: Int, _ v: [ChatMessage]) { lock.withLock { parts[i] = v } }
        func all() -> [ChatMessage] { lock.withLock { parts.flatMap { $0 } } }
    }
}

/// 채팅에 그릴 한 덩어리
enum ChatItem: Identifiable, Equatable {
    case human(ChatMessage, continuing: Bool)
    /// meta: 아래에 붙일 상태 줄의 요청(한 답에 묶인 질문들 중 마지막 말풍선에만). nil 이면 상태 줄 없음
    case request(ChatMessage, continuing: Bool, meta: ChatMessage?)
    /// seg: 한 요청의 답을 끼워 넣은 글을 읽은 지점마다 나눈 순번(0 = 요청 바로 아래)
    case claude(requestId: Int, seg: Int, model: String?, parts: [ClaudePart], cards: [CodeResult], progress: ProgressLine?)
    /// 시스템 안내 한 줄(예: 다른 방에서 갈라졌어요)
    case notice(ChatMessage)

    var id: String {
        switch self {
        case .notice(let m): "n\(m.id)"
        case .human(let m, _): "m\(m.id)"
        case .request(let m, _, _): "r\(m.id)"
        case .claude(let rid, let seg, _, _, _, _): "c\(rid)-\(seg)"
        }
    }
}

/// 채팅 목록(LazyVStack)의 한 줄. Claude 답 한 덩어리는 머리줄·조각(묶음)·진행 줄·코드 카드로 나눠 넣는다.
/// 답이 한 줄이면 높이가 수만 px 가 되어 목록이 맨 아래 위치를 잘못 짐작한다(빈 화면·맨 아래로 안 감)
struct ChatRow: Identifiable, Equatable {
    enum Kind: Equatable {
        /// 사람 말풍선·요청·안내 줄은 그대로 한 줄
        case item(ChatItem)
        case claudeHead(model: String?)
        case claudePart(ClaudePart)
        /// 이어진 도구·생각 줄 묶음. live 면 진행 중 표시
        case claudeSteps([ClaudePart], live: Bool)
        /// 주 에이전트가 보낸 마지막 할 일 목록(mcp__rooms__plan). live 면 펼쳐 둔다
        case claudePlan([PlanItem], live: Bool)
        case claudeProgress(ProgressLine)
        case claudeCard(CodeResult)
    }
    let id: String
    let kind: Kind
    /// 위 줄과의 간격
    let gap: CGFloat

    /// Claude 답 덩어리를 줄로 편다(빈 묶음·숨긴 도구는 뺀다)
    /// plan: 이 답에 붙일 할 일 목록(요청 전체의 마지막 목록을 그 요청의 마지막 블록에만 넘긴다)
    static func rows(_ item: ChatItem, gap: CGFloat, plan: [PlanItem]? = nil) -> [ChatRow] {
        guard case .claude(_, _, let model, let parts, let cards, let progress) = item else { return [ChatRow(id: item.id, kind: .item(item), gap: gap)] }
        var out: [ChatRow] = []
        if !parts.isEmpty || progress != nil {
            out.append(ChatRow(id: "\(item.id):h", kind: .claudeHead(model: model), gap: gap))
            let shown = parts.filter { if case .tool(_, _, let name, _) = $0 { !ToolText.isHidden(name) } else { true } }
            // 선택 창(질문 카드)은 작업 묶음에 접어 넣지 않는다
            let chunks = StepGroups.chunks(shown.map { p in
                if case .tool(_, _, let name, _) = p { name != QuestionForm.toolName } else if case .thinking = p { true } else { false }
            })
            for (i, c) in chunks.enumerated() {
                switch c {
                case .single(let k): out.append(ChatRow(id: "\(item.id):\(shown[k].id)", kind: .claudePart(shown[k]), gap: 8))
                case .steps(let r):
                    out.append(ChatRow(id: "\(item.id):g\(shown[r.lowerBound].id)", kind: .claudeSteps(Array(shown[r]), live: progress != nil && i == chunks.count - 1), gap: 8))
                }
            }
            if let plan { out.append(ChatRow(id: "\(item.id):plan", kind: .claudePlan(plan, live: progress != nil), gap: 8)) }
            if let progress { out.append(ChatRow(id: "\(item.id):p", kind: .claudeProgress(progress), gap: 8)) }
        }
        for card in cards { out.append(ChatRow(id: "\(item.id):card:\(card.id)", kind: .claudeCard(card), gap: out.isEmpty ? gap : 8)) }
        return out
    }
}

struct ScrollRequest: Equatable {
    enum Kind { case top, codeCard }
    var kind: Kind
    var serial: Int
}

// MARK: 방 화면 상태

@MainActor @Observable
final class RoomModel {
    let roomId: Int
    @ObservationIgnored unowned let app: AppModel

    var state: JSON?
    var messages: [ChatMessage] = []
    var memberStatus: [Int: MemberStatus] = [:]
    var myModel = (model: "", effort: "")
    /// 내 권한 모드(이 맥·이 방). 기본 auto
    var myPermission = ComposerText.defaultPermission
    /// 백그라운드 작업 칸에 보일 작업(돌고 있는 것 + 마지막 작업 요청에서 끝난 것)
    private(set) var background: [BackgroundTask] = []
    /// [중단]을 눌러 응답을 기다리는 작업 id("멈추는 중…")
    private(set) var stopping: Set<String> = []
    var tab: String
    /// 사이드 채팅 칸을 열기 전의 탭(칸 위 ✕ 로 돌아간다)
    @ObservationIgnored private var previousTab = "repos"
    var loaded = false
    private(set) var items: [ChatItem] = []
    /// 목록에 그리는 줄(items 를 편 것)
    private(set) var rows: [ChatRow] = []
    /// 줄 id → 순서(채팅 고르기가 조각 순서를 정한다)
    @ObservationIgnored private(set) var rowIndex: [String: Int] = [:]
    /// 채팅 전체 글 고르기
    @ObservationIgnored private(set) lazy var selection = ChatSelection(room: self)
    /// items 가 바뀔 때마다 올라간다(채팅이 맨 아래로 갈지 정한다)
    private(set) var version = 0
    var stick = false
    /// 공유 파일이 바뀔 때마다 올라간다(답 안 시각화 카드가 다시 읽는다)
    private(set) var sharedVersion = 0
    /// 서버에 더 오래된 메시지가 남았는지(채팅 맨 위에서 이어 불러온다)
    private(set) var hasMore = false
    private(set) var loadingOlder = false
    /// 이전 기록을 붙이기 전 맨 위 항목 id. 붙인 뒤 이 항목이 맨 위에 보이게 스크롤 위치를 맞춘다
    private(set) var olderAnchor: String?
    /// 이전 기록을 붙일 때마다 올라간다
    private(set) var olderSerial = 0
    var openTools: Set<String> = []
    /// 서브에이전트 카드 중 기본 펼침 상태(작업 중이면 펼침, 끝났으면 접힘)를 뒤집은 것
    var toggledAgents: Set<String> = []
    var openDiffs: Set<String> = []
    var scrollRequest: ScrollRequest?
    /// 공유 파일 경로 목록(공유 파일 탭)
    var shared: [String]?
    /// 이 모델을 그리고 있는 방 화면 수(AppModel.currentRoom 을 비울지 정한다)
    @ObservationIgnored var shownViews = 0
    /// 내가 나가거나 지운 방의 삭제 알림은 따로 안내하지 않는다
    @ObservationIgnored var leaving = false

    @ObservationIgnored private var loading = false
    @ObservationIgnored private var buffer: [CoreEvent] = []
    /// 방을 읽은 직후 쌓아 둔 알림을 반영하는 동안, 그 알림이 이미 바꾼 메시지 id(순서 검사는 읽은 값과만 한다)
    @ObservationIgnored private var bufferedIds: Set<Int> = []
    @ObservationIgnored private var scrollSerial = 0
    /// 입력창 상태(글·대상·자동완성). init 끝에서 만든다
    @ObservationIgnored private(set) var composer: ComposerModel!
    /// 레포 탭 상태
    @ObservationIgnored private(set) var repos: ReposModel!
    /// 도구(커넥터) 팝오버 상태
    @ObservationIgnored private(set) var tools: ToolsModel!

    init(roomId: Int, app: AppModel, tab: String = "repos") {
        self.roomId = roomId
        self.app = app
        self.tab = tab
        composer = ComposerModel(room: self, app: app)
        repos = ReposModel(room: self)
        tools = ToolsModel(room: self)
    }

    // MARK: 파생 값

    var me: Int? { app.user?["id"]?.int }
    var roomName: String { state?["room"]?["name"]?.string ?? app.roomNames[roomId] ?? "" }
    var memberCount: Int { state?["members"]?.array?.count ?? 0 }
    var isPublic: Bool { state?["room"]?["isPublic"]?.bool ?? true }
    /// 방 컨텍스트 크기(서버가 대화 원본 마지막 답으로 계산 — 방 멤버 모두 같은 값). 아직 답이 없으면 nil
    var context: (tokens: Int, model: String?)? {
        guard let c = state?["context"], c["compacted"]?.bool != true, let t = c["tokens"]?.int else { return nil }
        return (t, c["model"]?.string)
    }
    /// 숫자가 없을 때 머리줄 문구: 아직 Claude 답이 없으면 "새 대화", /compact 직후면 "압축됨"
    var contextEmptyText: String { state?["context"]?["compacted"]?.bool == true ? "컨텍스트 · 압축됨" : "컨텍스트 · 새 대화" }
    /// 나를 뺀 멤버 이름(@ 자동완성)
    var memberNames: [String] {
        (state?["members"]?.array ?? []).filter { $0["userId"]?.int != me }.compactMap { $0["name"]?.string }
    }
    var defaultModel: String { state?["room"]?["defaultModel"]?.string ?? "" }
    var defaultEffort: String { state?["room"]?["defaultEffort"]?.string ?? "" }
    var isOwner: Bool {
        state?["members"]?.array?.contains { $0["userId"]?.int == me && $0["isOwner"]?.bool == true } ?? false
    }
    /// 승인 대기는 방이 열리기 전에 온 알림도 놓치지 않게 AppModel 이 받아 둔다
    var approvals: [Int: ApprovalWait] { app.roomApprovals[roomId] ?? [:] }
    /// 첫 코드 카드 줄의 id
    var firstCardItemID: String? {
        rows.first { if case .claudeCard = $0.kind { true } else { false } }?.id
    }
    var cardKeys: [String] {
        items.flatMap { item -> [String] in
            if case .claude(_, _, _, _, let cards, _) = item { cards.map(\.id) } else { [] }
        }
    }

    // MARK: 불러오기

    func start() async {
        _ = app.takeRoomEvents(roomId) // 지금 읽는 서버 상태보다 오래된 알림은 버린다
        if loaded {
            // 기억한 방: 미뤄 둔 묶기를 하고 바로 보여 준 뒤, 뒤에서 최신 기록으로 맞춘다
            if needsRebuild { needsRebuild = false; rebuild() }
            stick = true
            version += 1
        }
        await load()
    }

    func load() async {
        guard !loading else { return }
        loading = true
        buffer = []
        defer { loading = false }
        let clock = ContinuousClock()
        let t0 = clock.now
        guard let data = try? await app.call("openRoom", .object(["roomId": .number(Double(roomId))])) else {
            app.screen = .rooms
            return
        }
        let t1 = clock.now
        messages = await MessageBuilder.build(data["messages"]?.array ?? []) // 읽는 동안 도착한 알림은 계속 buffer 에 쌓인다
        hasMore = data["hasMore"]?.bool ?? false
        state = data["state"]
        memberStatus = [:]
        if case .object(let o)? = data["memberStatus"] {
            for (k, v) in o { if let id = Int(k) { memberStatus[id] = Self.memberStatus(v) } }
        }
        myModel = (data["myModel"]?["model"]?.string ?? "", data["myModel"]?["effort"]?.string ?? "")
        myPermission = data["myPermission"]?.string ?? ComposerText.defaultPermission
        loaded = true
        // 읽는 동안 도착한 알림을 순서대로 반영(이미 더 새로운 상태로 읽혔으면 되돌리지 않는다)
        let pending = buffer
        buffer = []
        loading = false
        bufferedIds = []
        for e in pending { apply(e, buffered: true) }
        bufferedIds = []
        rebuild()
        stick = true
        if app.claude == nil { Task { await app.refreshClaude() } }
        // 1초 넘게 걸린 열기는 단계별 시간을 core.log 에 남긴다(첫 그리기 = 다음 메인 차례까지)
        let t2 = clock.now
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in DispatchQueue.main.async { c.resume() } }
        let t3 = clock.now
        if t3 - t0 >= .seconds(1) {
            func ms(_ d: Duration) -> Int { Int(d / .milliseconds(1)) }
            let text = "방 \(roomId) 열기 \(ms(t3 - t0))ms · 코어 응답 \(ms(t1 - t0))ms · 읽기·묶기 \(ms(t2 - t1))ms · 첫 그리기 \(ms(t3 - t2))ms · 메시지 \(messages.count)개"
            Task { _ = try? await app.call("log", .object(["text": .string(text)]), toast: false) }
        }
    }

    /// 가지고 있는 가장 오래된 메시지보다 이전 기록을 더 불러와 앞에 붙인다. 이미 있는 id 는 그대로 둔다
    func loadOlder() async {
        guard hasMore, !loadingOlder, !loading, let beforeId = messages.first?.id else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        guard let data = try? await app.call("loadOlder", .object([
            "roomId": .number(Double(roomId)), "beforeId": .number(Double(beforeId)),
        ])) else { return }
        // 읽는 사이 방을 다시 불러왔으면(목록이 바뀜) 이 결과는 버린다
        guard messages.first?.id == beforeId else { return }
        let known = Set(messages.map(\.id))
        let older = await MessageBuilder.build((data["messages"]?.array ?? []).filter { !known.contains($0["id"]?.int ?? -1) })
        guard messages.first?.id == beforeId else { return } // 해석하는 사이 또 바뀌었으면 버린다
        olderAnchor = items.first?.id
        messages = (older + messages).sorted { $0.id < $1.id }
        hasMore = data["hasMore"]?.bool ?? false
        rebuild(follow: false)
        olderSerial += 1
    }

    // MARK: 알림

    /// 방 알림을 받는다. 읽는 중이면 모아 두었다가 읽기가 끝나면 반영
    func ingest(_ events: [CoreEvent]) {
        guard !events.isEmpty else { return }
        if loading { buffer.append(contentsOf: events); return }
        for e in events { apply(e, buffered: false) }
        if AppModel.capturing { rebuild(); return } // 캡처는 알림 바로 뒤에 찍는다
        // 화면에 없는 기억한 방은 들어갈 때 한 번 묶는다
        guard app.currentRoom === self else { needsRebuild = true; return }
        scheduleRebuild()
    }

    /// 끝난 요청의 답 블록·백그라운드 작업 계산 결과. 요청 상태·답 끝남·이벤트 수가 같으면 다시 묶을 때 재사용한다
    private struct BlockEntry {
        var status: String
        var answeredAt: Double?
        var events: Int
        var blocks: [(anchor: Int, item: ChatItem)]
        var bg: [BackgroundTask]
    }
    @ObservationIgnored private var blockCache: [Int: BlockEntry] = [:]
    /// 이벤트가 아직 없는 실행 중 요청을 처음 본 시각(ms). 진행 시간을 실행 시작부터 잰다
    @ObservationIgnored private var runStartSeen: [Int: Double] = [:]
    private var needsRebuild = false
    private var rebuildPending = false
    private var lastSlowLog = Date.distantPast

    /// 알림은 하나씩 오고 답이 길면 다시 묶기가 무겁다. 50ms 안에 몰려 온 알림은 한 번에 묶는다
    private func scheduleRebuild() {
        guard !rebuildPending else { return }
        rebuildPending = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(50))
            guard let self else { return }
            rebuildPending = false
            let clock = ContinuousClock()
            let t0 = clock.now
            rebuild()
            // 0.2초를 넘으면 core.log 에 남긴다(5초에 한 번까지)
            let took = clock.now - t0
            if took >= .milliseconds(200), Date().timeIntervalSince(lastSlowLog) > 5 {
                lastSlowLog = Date()
                let text = "방 \(roomId) 다시 묶기 \(Int(took / .milliseconds(1)))ms · 메시지 \(messages.count)개"
                Task { _ = try? await app.call("log", .object(["text": .string(text)]), toast: false) }
            }
        }
    }

    func apply(_ e: CoreEvent, buffered: Bool = false) {
        let p = e.payload
        switch p["type"]?.string {
        case "message.new", "message.update":
            guard let json = p["message"], let m = ChatMessage(json), json["roomId"]?.int == roomId else { return }
            let old = buffered || m.kind == "claude_request" ? messages.first(where: { $0.id == m.id }) : nil
            if buffered {
                if let old, RequestStatus.isStale(incoming: m.status, existing: old.status, existingFromBuffer: bufferedIds.contains(m.id)) { return }
                bufferedIds.insert(m.id)
            }
            // [다시 보내기]: 서버가 옛 이벤트와 답 끝남을 지웠으니 맥도 이 요청의 옛 이벤트를 지우고 새로 묶는다
            if let old, m.kind == "claude_request", RequestStatus.isRetry(old: old.status, new: m.status) {
                messages.removeAll { $0.kind == "claude_event" && $0.requestId == m.id }
                runStartSeen[m.id] = nil
            }
            upsert(m)
            if m.kind == "claude_request", m.status == "done" { sharedChanged() } // Claude 가 만든 파일이 공유 목록에 생겼을 수 있다
            if m.kind == "claude_request", m.userId == me, m.status == "done" { repos.codeStatus = repos.codeStatus.filter { $0.value != "local_changes" } } // 내 실행이 끝나면 내가 고친 내용은 함께 올라갔다
        case "shared.changed":
            if p["roomId"]?.int == roomId {
                sharedChanged()
                PreviewWindows.shared.sharedChanged(room: self)
            }
        case "local.repos":
            if p["roomId"]?.int == roomId, tab == "repos", app.currentRoom === self { Task { await repos.refresh() } }
        case "local.code":
            if p["roomId"]?.int == roomId, let rid = p["repoId"]?.int { repos.codeStatus[rid] = p["status"]?.string }
        case "local.sharedConflict":
            if p["roomId"]?.int == roomId { app.toast(PanelText.conflictToast(count: p["paths"]?.array?.count ?? 0)) }
        case "room.state":
            if p["state"]?["room"]?["id"]?.int == roomId {
                state = p["state"]
                if tab == "repos", app.currentRoom === self { Task { await repos.refresh() } }
            }
        case "room.delete":
            // 기억해 둔 방에도 알림이 오므로, 지금 보고 있는 방일 때만 목록으로 보낸다
            if p["roomId"]?.int == roomId, !leaving {
                app.forgetRoom(roomId)
                if app.currentRoom === self {
                    app.toast("방이 삭제됐어요")
                    app.screen = .rooms
                }
            }
        case "member.status":
            if p["roomId"]?.int == roomId, let uid = p["userId"]?.int { memberStatus[uid] = Self.memberStatus(p["status"]) }
        default:
            break
        }
    }

    private static func memberStatus(_ j: JSON?) -> MemberStatus {
        MemberStatus(
            repos: j?["repos"]?.array?.compactMap(\.string) ?? [],
            readDirs: j?["readDirs"]?.array?.compactMap(\.string) ?? [],
            claude: j?["claude"]?.bool ?? false)
    }

    private func upsert(_ m: ChatMessage) {
        if let i = messages.firstIndex(where: { $0.id == m.id }) { messages[i] = m }
        else { messages.append(m); messages.sort { $0.id < $1.id } }
    }

    // MARK: 공유 파일

    private func sharedChanged() {
        sharedVersion += 1
        composer.invalidateShared()
        if tab == "shared" { Task { await loadShared() } } else { shared = nil }
    }

    func loadShared() async {
        guard let j = try? await app.call("listShared", .object(["roomId": .number(Double(roomId))])) else { return }
        shared = (j.array ?? []).compactMap { $0["path"]?.string }
    }

    /// 공유 파일 미리보기 창을 연다(이미 열려 있으면 앞으로)
    func openPreview(_ path: String) { PreviewWindows.shared.open(room: self, path: path) }

    /// 공유 파일(path 가 없으면 공유 폴더)을 기본 앱으로 열거나 Finder 에서 보여 준다
    func openShared(_ path: String?, reveal: Bool) async {
        var a: [String: JSON] = ["reveal": .bool(reveal)]
        if let path { a["path"] = .string(path) }
        guard let r = try? await req("openShared", a), let p = r["path"]?.string else { return }
        if r["reveal"]?.bool == true { MacActions.reveal(p) } else { MacActions.open(p) }
    }

    /// 이 방 기준 코어 호출(roomId 를 자동으로 붙인다)
    @discardableResult
    func req(_ name: String, _ extra: [String: JSON] = [:], timeout: Duration? = .seconds(120), toast: Bool = true) async throws -> JSON {
        var a = extra
        a["roomId"] = .number(Double(roomId))
        return try await app.call(name, .object(a), timeout: timeout, toast: toast)
    }

    // MARK: 사이드 채팅

    /// 이 방의 사이드 채팅(앱이 켜져 있는 동안 AppModel 이 방 id 로 들고 있다)
    var side: SideChatModel? { app.sideChats[roomId] }

    /// 고른 글로 새 사이드 채팅을 열고(앞 것은 버림) 오른쪽 칸을 그 탭으로 바꾼다
    func openSideChat(quote: String) {
        app.sideChats[roomId]?.discard()
        let s = SideChatModel(roomId: roomId, quote: quote, app: app)
        app.sideChats[roomId] = s
        if tab != "side" { previousTab = tab }
        tab = "side"
        s.focus()
    }

    /// 칸 위 ✕: 열기 전 탭으로 돌아간다. 사이드 채팅은 남긴다(탭으로 다시 연다)
    func closeSidePanel() { tab = previousTab == "side" ? "repos" : previousTab }

    /// 사이드 답 조각: 방 답(claudeBlocks)과 같은 서브에이전트 묶기·생각 시간 규칙(구간·공지·시각화 붙이기 없음)
    nonisolated static func sideParts(_ events: [ParsedEvent], running: Bool) -> [ClaudePart] {
        let run = events.flatMap(\.run)
        let secs = RunProgress.thinkingSeconds(run)
        let finished = RunProgress.finishedToolIds(run)
        let entries = events.flatMap { e in e.parts.map { (part: $0, parent: e.parent) } }
        let agentIds = Set(entries.compactMap { e -> String? in
            if case .tool(_, let id, let name, _) = e.part, RunProgress.isAgentTool(name) { id } else { nil }
        })
        let grouped = RunProgress.groupByParent(entries, parent: { $0.parent }, parents: agentIds)
        func render(_ list: [(part: ClaudePart, parent: String?)]) -> [ClaudePart] {
            list.map { entry in
                switch entry.part {
                case .tool(let key, let id, let name, let input) where RunProgress.isAgentTool(name):
                    return .agent(key: key, title: RunProgress.agentTitle(input), running: running && !finished.contains(id),
                                  parts: render(grouped.children[id] ?? []))
                case .thinking(let key, let text, _):
                    return .thinking(key: key, text: text, seconds: secs[key])
                default:
                    return entry.part
                }
            }
        }
        return render(grouped.top)
    }

    // MARK: 보내기·내 모델 선택

    /// sendMessage 가 돌려준 메시지를 바로 채팅에 넣는다(알림이 오기 전에도 보이게)
    func didSend(_ json: JSON) {
        guard let m = ChatMessage(json) else { return }
        upsert(m)
        rebuild()
        stick = true
    }

    /// 내 모델·노력 선택을 이 맥에 저장한다(빈 값 = 방 설정대로)
    func saveMyModel(model: String, effort: String) {
        let before = myModel
        myModel = (model, effort)
        Task {
            do { _ = try await app.call("setRoomModel", .object(["roomId": .number(Double(roomId)), "model": .string(model), "effort": .string(effort)])) }
            catch { myModel = before }
        }
    }

    /// 내 권한 모드를 이 맥에 저장한다(이 방, 내 요청에만 적용)
    func savePermission(_ mode: String) {
        let before = myPermission
        myPermission = mode
        Task {
            do { _ = try await app.call("setRoomPermission", .object(["roomId": .number(Double(roomId)), "mode": .string(mode)])) }
            catch { myPermission = before }
        }
    }

    // MARK: 요청 중단·다시 보내기

    func cancel(_ requestId: Int) {
        Task { _ = try? await app.call("cancelRequest", .object(["roomId": .number(Double(roomId)), "requestId": .number(Double(requestId))])) }
    }

    /// 대기 중인 내 요청을 실행 중인 Claude 에게 바로 보낸다(결과는 요청 상태 알림으로 온다)
    func inject(_ requestId: Int) {
        Task { _ = try? await app.call("injectRequest", .object(["roomId": .number(Double(roomId)), "requestId": .number(Double(requestId))])) }
    }

    // MARK: 백그라운드 작업 중단·상세

    /// [중단]은 그 작업을 띄운 요청의 요청자 또는 방장만
    func canStop(_ t: BackgroundTask) -> Bool {
        isOwner || messages.first { $0.id == t.requestId }?.userId == me
    }

    /// 확인 없이 멈춘다. 응답이 올 때까지 줄에 "멈추는 중…", 실패하면 토스트(call 이 띄운다)
    func stopTask(_ t: BackgroundTask) {
        guard stopping.insert(t.id).inserted else { return }
        Task {
            _ = try? await req("stopTask", ["requestId": .number(Double(t.requestId)), "taskId": .string(t.id)])
            // 성공이면 곧 task_notification 으로 줄이 끝남으로 옮겨 간다. 그러지 않아도 잠시 뒤 [중단]을 다시 보인다
            try? await Task.sleep(for: .seconds(5))
            stopping.remove(t.id)
        }
    }

    /// 실행 중인 맥에서 읽은 지금까지의 출력. 실패하면 오류 코드를 돌려준다(NOT_RUNNING 등)
    func taskOutput(_ t: BackgroundTask) async -> Result<(text: String, truncated: Bool), CoreError> {
        do {
            let r = try await req("taskOutput", ["requestId": .number(Double(t.requestId)), "taskId": .string(t.id)], timeout: .seconds(30), toast: false)
            return .success((r["output"]?.string ?? "", r["truncated"]?.bool == true))
        } catch {
            return .failure(error as? CoreError ?? .notRunning)
        }
    }

    /// 상세 시트의 전체 설명(명령 원문·지시문)
    func taskDetail(_ t: BackgroundTask) -> String {
        let run = messages.compactMap { $0.kind == "claude_event" && $0.requestId == t.requestId ? $0.event : nil }.flatMap(\.run)
        return BackgroundTasks.fullDetail(t, events: run)
    }

    /// 이 방에 실행 중인 Claude 요청이 있는지
    var hasRunningRequest: Bool { messages.contains { $0.kind == "claude_request" && $0.status == "running" } }

    func retry(_ requestId: Int) {
        Task { _ = try? await app.call("retry", .object(["roomId": .number(Double(roomId)), "requestId": .number(Double(requestId))])) }
    }

    // MARK: 캡처가 쓰는 화면 조작

    func setAllDiffs(open: Bool) {
        // 코드 카드 diff 는 key 가 카드 id 다
        openDiffs = open ? Set(cardKeys) : []
    }

    func scroll(_ kind: ScrollRequest.Kind) {
        scrollSerial += 1
        scrollRequest = ScrollRequest(kind: kind, serial: scrollSerial)
    }

    // MARK: 채팅 항목 만들기(room.js renderMessages 와 같은 순서)

    /// follow 가 false 면 version 을 올리지 않는다(이전 기록을 앞에 붙일 때 채팅이 맨 아래로 따라가지 않게)
    private func rebuild(follow: Bool = true) {
        var events: [Int: [ParsedEvent]] = [:]
        for m in messages where m.kind == "claude_event" {
            if let rid = m.requestId, let ev = m.event { events[rid, default: []].append(ev) }
        }
        // 한 답에 묶인 질문: 끼워 넣은 요청(injecting·injected)은 request_id 가 부모(실행한 요청)다.
        // 상태 줄은 묶음의 마지막 말풍선에만 붙이고 부모 상태를 보인다(보내는 중이면 그 요청 상태)
        let requests = messages.filter { $0.kind == "claude_request" }
        let byId = Dictionary(requests.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        func runOf(_ m: ChatMessage) -> Int { ["injecting", "injected"].contains(m.status) ? (m.requestId ?? m.id) : m.id }
        var lastOfRun: [Int: Int] = [:]
        for m in requests { lastOfRun[runOf(m)] = max(lastOfRun[runOf(m)] ?? 0, m.id) }
        // 답 블록은 놓일 말풍선(anchor) 아래에 붙인다. anchor 가 목록에 없으면 실행한 요청 아래로
        var blocksAfter: [Int: [ChatItem]] = [:]
        var bgPerRequest: [[BackgroundTask]] = []
        for m in requests {
            let evs = events[m.id] ?? []
            let entry: BlockEntry
            if m.status != "running", let c = blockCache[m.id], c.status == m.status, c.answeredAt == m.answeredAt, c.events == evs.count {
                entry = c
            } else {
                let list = BackgroundTasks.build(evs.flatMap(\.run), requestRunning: m.status == "running").map { t -> BackgroundTask in
                    var t = t
                    t.requestId = m.id
                    return t
                }
                entry = BlockEntry(status: m.status, answeredAt: m.answeredAt, events: evs.count, blocks: claudeBlocks(m, evs), bg: list)
                if m.status != "running" { blockCache[m.id] = entry }
            }
            bgPerRequest.append(entry.bg)
            for (anchor, block) in entry.blocks {
                blocksAfter[byId[anchor] == nil ? m.id : anchor, default: []].append(block)
            }
        }
        for k in blockCache.keys where byId[k] == nil { blockCache[k] = nil }
        var out: [ChatItem] = []
        var lastHuman: Int?
        for m in messages {
            switch m.kind {
            case "chat":
                out.append(.human(m, continuing: m.userId != nil && m.userId == lastHuman))
                lastHuman = m.userId
            case "claude_request":
                let run = runOf(m)
                let meta: ChatMessage? = lastOfRun[run] != m.id ? nil : (m.status == "injecting" ? m : byId[run] ?? m)
                out.append(.request(m, continuing: m.userId != nil && m.userId == lastHuman, meta: meta))
                lastHuman = m.userId
                if let blocks = blocksAfter[m.id], !blocks.isEmpty { out.append(contentsOf: blocks); lastHuman = nil }
            case "notice":
                out.append(.notice(m))
                lastHuman = nil
            default:
                break
            }
        }
        items = out
        // 할 일 목록: 요청마다 주 에이전트가 보낸 마지막 plan 을 그 요청의 마지막 블록에 붙인다.
        // 서브에이전트가 한 일은 .agent 안으로 옮겨져 있어, 블록 최상위 조각의 plan 호출이 곧 주 에이전트의 것이다
        var plans: [Int: [PlanItem]] = [:]
        var lastBlock: [Int: String] = [:]
        for item in out {
            guard case .claude(let rid, _, _, let parts, _, _) = item else { continue }
            let calls = parts.compactMap { p -> (name: String, input: JSON)? in if case .tool(_, _, let name, let input) = p { (name, input) } else { nil } }
            if let p = PlanList.latest(calls) { plans[rid] = p }
        }
        for item in out { if case .claude(let rid, _, _, _, _, _) = item { lastBlock[rid] = item.id } }
        // 같은 사람이 이어 보낸 메시지는 간격 4, 그 밖은 12(맨 위는 0)
        rows = out.enumerated().flatMap { i, item -> [ChatRow] in
            let gap: CGFloat = switch item {
            case _ where i == 0: 0
            case .human(_, let c), .request(_, let c, _): c ? 4 : 12
            case .claude, .notice: 12
            }
            var plan: [PlanItem]?
            if case .claude(let rid, _, _, _, _, _) = item, lastBlock[rid] == item.id { plan = plans[rid] }
            return ChatRow.rows(item, gap: gap, plan: plan)
        }
        rowIndex = Dictionary(rows.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        let bg = BackgroundTasks.visible(perRequest: bgPerRequest)
        if bg != background { background = bg }
        if follow { version += 1 }
    }

    /// 요청 하나의 답을 끼워 넣은 글이 들어간 지점마다 나눈다(시간 순서). 0번은 요청 아래, k번은 k번째로 들어간 요청 아래(anchor)에 놓인다.
    /// 지금 단계 줄은 마지막 블록에만, 지난 시간은 그 블록이 시작된 시각(들어간 시각)부터 잰다. 코드 카드는 마지막 블록에
    private func claudeBlocks(_ req: ChatMessage, _ events: [ParsedEvent]) -> [(anchor: Int, item: ChatItem)] {
        let cards = events.flatMap(\.cards)
        let model = events.filter { $0.parent == nil }.compactMap(\.model).first
        let run = events.flatMap(\.run)
        let running = req.status == "running"
        // 첫 답이 끝났고 백그라운드만 도는 중이면 진행 줄·live 묶음 없이 끝난 답처럼 둔다(답 끝남은 이벤트가 아니라 answeredAt 에만 남는다)
        let working = running && req.answeredAt == nil
        let secs = RunProgress.thinkingSeconds(run)
        let finished = RunProgress.finishedToolIds(run)

        // 블록: 요청 아래(0번) + 끼워 넣은 요청이 들어갈 때마다 그 말풍선 아래 + 답이 끝난 뒤 백그라운드 작업이 끝날 때마다 같은 말풍선 아래(공지 줄이 맨 위)
        var anchors = [req.id]
        // 지난 시간은 실행이 시작된(첫 이벤트가 온) 시각부터. 요청을 보낸 시각부터 재면 대기 시간이 들어간다
        var since = [events.first?.at ?? (working ? runStartFallback(req.id) : req.createdAt)]
        var notices: [ClaudePart?] = [nil]
        var injected: Set<Int> = []
        var segOf: [Int] = []
        for e in events {
            // 같은 요청의 두 번째 표시(들어감 → 읽음)는 건너뛴다
            if let id = e.injectReadId, id != req.id, injected.insert(id).inserted { anchors.append(id); since.append(e.at); notices.append(nil) }
            // 답 끝남 표시는 서버가 이벤트로 중계하지 않고 요청의 answeredAt 에만 남긴다. 그 뒤에 온 주 에이전트의 작업 끝남 알림마다 나눈다
            if let done = req.answeredAt {
                for r in e.run where e.at > done {
                    guard case .mainTaskDone(_, let name, let status) = r.kind else { continue }
                    anchors.append(anchors[anchors.count - 1])
                    since.append(e.at)
                    notices.append(.notice(key: "bg:\(r.key)", text: BackgroundTasks.noticeText(name: name, status: status), warn: status != .completed))
                }
            }
            segOf.append(anchors.count - 1)
        }

        // 서브에이전트가 한 일은 그 도구 카드 안으로 옮긴다(부모를 모르는 이벤트는 최상위에 남는다)
        let entries = events.enumerated().flatMap { i, e in e.parts.map { (part: $0, parent: e.parent, seg: segOf[i]) } }
        let agentIds = Set(entries.compactMap { e -> String? in
            if case .tool(_, let id, let name, _) = e.part, RunProgress.isAgentTool(name) { id } else { nil }
        })
        let grouped = RunProgress.groupByParent(entries, parent: { $0.parent }, parents: agentIds)
        func render(_ list: [(part: ClaudePart, parent: String?, seg: Int)]) -> [ClaudePart] {
            list.map { entry in
                switch entry.part {
                case .tool(let key, let id, let name, let input) where RunProgress.isAgentTool(name):
                    return .agent(key: key, title: RunProgress.agentTitle(input), running: running && !finished.contains(id),
                                  parts: render(grouped.children[id] ?? []))
                case .thinking(let key, let text, _):
                    return .thinking(key: key, text: text, seconds: secs[key])
                default:
                    return entry.part
                }
            }
        }

        var partsAt = anchors.indices.map { k -> [ClaudePart] in
            var parts = render(grouped.top.filter { $0.seg == k })
            if let n = notices[k] { parts.insert(n, at: 0) }
            return parts
        }
        // 끝난 답에는, 이 답에서 outputs 에 쓴 시각화 파일 중 어느 블록의 글에도 `@outputs/…` 줄로 안 적은 것을 카드로 붙인다
        if !working { partsAt[partsAt.count - 1] += Self.writtenVisuals(events.flatMap(\.parts), shown: partsAt.flatMap { $0 }, requestId: req.id) }
        var out: [(anchor: Int, item: ChatItem)] = []
        for k in anchors.indices {
            let last = k == anchors.count - 1
            let parts = partsAt[k]
            var progress: ProgressLine?
            if last && working {
                let step = RunProgress.step(events.indices.filter { segOf[$0] == k }.flatMap { events[$0].run })
                progress = ProgressLine(label: step.label, detail: step.detail, since: since[k])
            }
            let segCards = last ? cards : []
            if parts.isEmpty && segCards.isEmpty && progress == nil { continue }
            out.append((anchors[k], .claude(requestId: req.id, seg: k, model: model, parts: parts, cards: segCards, progress: progress)))
        }
        return out
    }

    private func runStartFallback(_ id: Int) -> Double {
        if let t = runStartSeen[id] { return t }
        let t = Date().timeIntervalSince1970 * 1000
        runStartSeen[id] = t
        return t
    }

    /// 도구 줄 중 Write 로 outputs 에 쓴 시각화 파일(중복·이미 카드로 그린 것 제외)
    private static func writtenVisuals(_ all: [ClaudePart], shown: [ClaudePart], requestId: Int) -> [ClaudePart] {
        var seen = Set<String>()
        for case .text(_, let blocks) in shown {
            for case .paragraph(let t) in blocks { if let v = VisualLine.match(String(t.characters)) { seen.insert(v.path) } }
        }
        var out: [ClaudePart] = []
        for case .tool(_, _, let name, let input) in all where name == "Write" {
            guard let fp = input["file_path"]?.string, let v = VisualLine.written(fp), seen.insert(v.path).inserted else { continue }
            out.append(.visual(key: "vis:\(requestId):\(v.path)", path: v.path, kind: v.kind))
        }
        return out
    }
}

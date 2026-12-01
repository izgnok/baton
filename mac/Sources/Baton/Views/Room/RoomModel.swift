import Foundation
import Observation

/// 줄마다 펼침 여부(도구·생각·서브에이전트·diff·묶음·할 일·조각 목록). 한 줄을 펼쳐도 그 줄만 다시 그리도록 key 마다 따로 관찰한다.
/// 줄 안 @State 와 달리 지연 목록이 줄을 버렸다 다시 만들어도 남는다
@MainActor
final class OpenFlags {
    /// nil: 아직 누르지 않음(뷰가 정한 기본값을 따른다)
    @MainActor @Observable final class Flag { var on: Bool? }
    private var flags: [String: Flag] = [:]

    /// 읽는 뷰가 이 key 만 관찰하도록 처음 읽을 때 만든다
    private func flag(_ key: String) -> Flag {
        if let f = flags[key] { return f }
        let f = Flag()
        flags[key] = f
        return f
    }

    func contains(_ key: String) -> Bool { flag(key).on ?? false }
    /// 누른 값. 아직 안 눌렀으면 nil
    func chosen(_ key: String) -> Bool? { flag(key).on }
    func set(_ key: String, _ open: Bool) { flag(key).on = open }
    func toggle(_ key: String) { flag(key).on = !contains(key) }
    func set(_ keys: [String], open: Bool) { for k in keys where contains(k) != open { flag(k).on = open } }
    func closeAll() { for f in flags.values where f.on == true { f.on = false } }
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
    /// id 오름차순(넣을 때는 upsert). 바뀔 때마다 실행 중 요청 여부를 다시 센다(뷰가 messages 전체를 관찰하지 않게)
    var messages: [ChatMessage] = [] {
        didSet { hasRunningRequest = messages.reversed().contains { $0.kind == "claude_request" && $0.status == "running" } } // 실행 중 요청은 대개 끝 쪽
    }
    /// 이 방에 실행 중인 Claude 요청이 있는지
    private(set) var hasRunningRequest = false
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
    @ObservationIgnored let openTools = OpenFlags()
    /// 서브에이전트 카드 중 기본 펼침 상태(작업 중이면 펼침, 끝났으면 접힘)를 뒤집은 것
    @ObservationIgnored let toggledAgents = OpenFlags()
    @ObservationIgnored let openDiffs = OpenFlags()
    /// 작업 묶음·할 일 카드를 누른 값(줄 id). 안 눌렀으면 진행 중일 때만 펼친다
    @ObservationIgnored let openGroups = OpenFlags()
    /// 조각 목록에서 "이전 n개 보기"·"n개 더 보기"를 누른 것(묶음 줄 id·서브에이전트 key)
    @ObservationIgnored let shownAllParts = OpenFlags()
    var scrollRequest: ScrollRequest?
    /// 공유 파일 경로 목록(공유 파일 탭)
    var shared: [String]?
    /// 이 모델을 그리고 있는 방 화면 수(AppModel.currentRoom 을 비울지 정한다)
    @ObservationIgnored var shownViews = 0
    /// 내가 나가거나 지운 방의 삭제 알림은 따로 안내하지 않는다
    @ObservationIgnored var leaving = false

    @ObservationIgnored private var loading = false
    /// 읽는 동안 도착한 알림(메시지 알림은 해석한 값과 함께)
    @ObservationIgnored private var buffer: [(CoreEvent, ChatMessage?)] = []
    /// 알림 해석(메인 밖) 차례. 반영은 도착 순서대로 메인에서
    @ObservationIgnored private var parsing: Task<Void, Never>?
    /// 방을 통째로 다시 읽을 때마다 올린다. 그 전에 시작한 알림 해석 결과(옛 상태)가 읽은 내용을 되돌리지 못하게
    @ObservationIgnored private var parseEpoch = 0
    /// 채팅 항목·줄 묶기(끝난 요청의 블록·줄을 기억한다)
    @ObservationIgnored private var builder = ChatBuilder()
    /// 답 글 마크다운을 이어진 글·블록으로 서식 입힌 것(조각 key → 값). body 마다 다시 입히지 않는다
    @ObservationIgnored private var flowCache: [String: [FlowPiece]] = [:]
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
    /// 지금 화면에 보이는 방인지(기억만 해 둔 방은 알림을 받아도 그리기·불러오기를 미룬다)
    var isVisible: Bool { app.currentRoom === self }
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
        parseEpoch += 1 // 이 전에 시작한 알림 해석 결과는 이 읽기보다 옛 상태일 수 있다
        builder.resetCache()
        defer { loading = false }
        let clock = ContinuousClock()
        let t0 = clock.now
        guard let data = try? await req("openRoom") else {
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
        for (e, m) in pending { apply(e, parsed: m, buffered: true) }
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
        guard let data = try? await req("loadOlder", ["beforeId": .number(Double(beforeId))]) else { return }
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

    /// 방 알림을 받는다. 메시지 알림의 해석(마크다운 포함)은 메인 밖에서 하고, 반영은 도착 순서대로 메인에서 한다
    func ingest(_ events: [CoreEvent]) {
        guard !events.isEmpty else { return }
        let roomId = roomId
        if AppModel.capturing { deliver(events.map { ($0, Self.parse($0, roomId: roomId)) }); return } // 캡처는 알림 바로 뒤에 찍는다
        let before = parsing
        let epoch = parseEpoch
        parsing = Task { [weak self] in
            let parsed = await Task.detached(priority: .userInitiated) { events.map { ($0, Self.parse($0, roomId: roomId)) } }.value
            await before?.value // 앞 알림이 먼저 반영된 뒤에
            guard let self else { return }
            // 해석하는 사이 방을 통째로 다시 읽었으면 메시지 알림은 읽은 내용보다 옛 것이라 버린다(done 을 running 으로 되돌리지 않게). 다른 알림은 그대로 반영
            deliver(epoch == parseEpoch ? parsed : parsed.map { ($0.0, nil) })
        }
    }

    /// 이 방 메시지 알림이면 메시지로 해석한다
    nonisolated private static func parse(_ e: CoreEvent, roomId: Int) -> ChatMessage? {
        let p = e.payload
        guard ["message.new", "message.update"].contains(p["type"]?.string), let json = p["message"], json["roomId"]?.int == roomId else { return nil }
        return ChatMessage(json)
    }

    /// 읽는 중이면 모아 두었다가 읽기가 끝나면 반영. 메시지가 바뀐 알림만 채팅을 다시 묶는다
    private func deliver(_ batch: [(CoreEvent, ChatMessage?)]) {
        if loading { buffer.append(contentsOf: batch); return }
        var changed = false
        for (e, m) in batch { if apply(e, parsed: m) { changed = true } }
        if AppModel.capturing { rebuild(); return }
        guard changed else { return }
        // 화면에 없는 기억한 방은 들어갈 때 한 번 묶는다
        guard isVisible else { needsRebuild = true; return }
        scheduleRebuild()
    }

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

    /// parsed: 메시지 알림을 미리 해석한 값(ingest 가 메인 밖에서). 메시지 목록을 바꿨으면 true
    @discardableResult
    private func apply(_ e: CoreEvent, parsed: ChatMessage?, buffered: Bool = false) -> Bool {
        let p = e.payload
        switch p["type"]?.string {
        case "message.new", "message.update":
            guard let m = parsed else { return false }
            let old = buffered || m.kind == "claude_request" ? messages.index(of: m.id).map { messages[$0] } : nil
            if buffered {
                if let old, RequestStatus.isStale(incoming: m.status, existing: old.status, existingFromBuffer: bufferedIds.contains(m.id)) { return false }
                bufferedIds.insert(m.id)
            }
            // [다시 보내기]: 서버가 옛 이벤트와 답 끝남을 지웠으니 맥도 이 요청의 옛 이벤트를 지우고 새로 묶는다
            if let old, m.kind == "claude_request", RequestStatus.isRetry(old: old.status, new: m.status) {
                messages.removeAll { $0.kind == "claude_event" && $0.requestId == m.id }
                builder.forgetRun(m.id)
            }
            messages.upsert(m)
            // 공유 목록·시각화 카드는 shared.changed 로만 다시 읽는다(실행이 공유 파일을 바꾸면 서버가 done 보다 먼저 보낸다)
            if m.kind == "claude_request", m.userId == me, m.status == "done" { repos.codeStatus = repos.codeStatus.filter { $0.value != "local_changes" } } // 내 실행이 끝나면 내가 고친 내용은 함께 올라갔다
            return true
        case "shared.changed":
            if p["roomId"]?.int == roomId {
                sharedChanged()
                PreviewWindows.shared.sharedChanged(room: self)
            }
        case "local.repos":
            if p["roomId"]?.int == roomId, tab == "repos", isVisible { Task { await repos.refresh() } }
        case "local.code":
            if p["roomId"]?.int == roomId, let rid = p["repoId"]?.int { repos.codeStatus[rid] = p["status"]?.string }
        case "local.sharedConflict":
            if p["roomId"]?.int == roomId { app.toast(PanelText.conflictToast(count: p["paths"]?.array?.count ?? 0)) }
        case "room.state":
            if p["state"]?["room"]?["id"]?.int == roomId {
                state = p["state"]
                if tab == "repos", isVisible { Task { await repos.refresh() } }
            }
        case "room.delete":
            // 기억해 둔 방에도 알림이 오므로, 지금 보고 있는 방일 때만 목록으로 보낸다
            if p["roomId"]?.int == roomId, !leaving {
                app.forgetRoom(roomId)
                if isVisible {
                    app.toast("방이 삭제됐어요")
                    app.screen = .rooms
                }
            }
        case "member.status":
            if p["roomId"]?.int == roomId, let uid = p["userId"]?.int { memberStatus[uid] = Self.memberStatus(p["status"]) }
        default:
            break
        }
        return false
    }

    private static func memberStatus(_ j: JSON?) -> MemberStatus {
        MemberStatus(
            repos: j?["repos"]?.array?.compactMap(\.string) ?? [],
            readDirs: j?["readDirs"]?.array?.compactMap(\.string) ?? [],
            claude: j?["claude"]?.bool ?? false)
    }

    // MARK: 공유 파일

    @ObservationIgnored private var sharedPending = false

    /// 공유 파일이 바뀌었다. 몰려 온 알림(큰 결과 파일마다 한 번씩 온다)은 100ms 묶어 한 번만 반영한다.
    /// 보이는 방의 [공유 파일] 탭이면 목록을 다시 받고(코어가 알림 때 이미 동기화하므로 목록만), 아니면 옛 목록을 둔다(탭이 보일 때 다시 읽는다)
    private func sharedChanged() {
        if AppModel.capturing { sharedVersion += 1; composer.invalidateShared(); return }
        guard !sharedPending else { return }
        sharedPending = true
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(100))
            guard let self else { return }
            sharedPending = false
            sharedVersion += 1
            composer.invalidateShared()
            if isVisible, tab == "shared", let j = try? await req("listSharedManifest", toast: false) {
                shared = (j.array ?? []).compactMap { $0["path"]?.string }
            }
        }
    }

    func loadShared() async {
        guard let j = try? await req("listShared") else { return }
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

    /// 사이드 답 조각(방 답과 같은 규칙, ChatBuilder.sideParts)
    nonisolated static func sideParts(_ events: [ParsedEvent], running: Bool) -> [ClaudePart] { ChatBuilder.sideParts(events, running: running) }

    // MARK: 보내기·내 모델 선택

    /// sendMessage 가 돌려준 메시지를 바로 채팅에 넣는다(알림이 오기 전에도 보이게)
    func didSend(_ json: JSON) {
        guard let m = ChatMessage(json) else { return }
        messages.upsert(m)
        rebuild()
        stick = true
    }

    /// 내 모델·노력 선택을 이 맥에 저장한다(빈 값 = 방 설정대로)
    func saveMyModel(model: String, effort: String) {
        let before = myModel
        myModel = (model, effort)
        Task {
            do { try await req("setRoomModel", ["model": .string(model), "effort": .string(effort)]) }
            catch { myModel = before }
        }
    }

    /// 내 권한 모드를 이 맥에 저장한다(이 방, 내 요청에만 적용)
    func savePermission(_ mode: String) {
        let before = myPermission
        myPermission = mode
        Task {
            do { try await req("setRoomPermission", ["mode": .string(mode)]) }
            catch { myPermission = before }
        }
    }

    // MARK: 요청 중단·다시 보내기

    func cancel(_ requestId: Int) {
        Task { try? await req("cancelRequest", ["requestId": .number(Double(requestId))]) }
    }

    /// 대기 중인 내 요청을 실행 중인 Claude 에게 바로 보낸다(결과는 요청 상태 알림으로 온다)
    func inject(_ requestId: Int) {
        Task { try? await req("injectRequest", ["requestId": .number(Double(requestId))]) }
    }

    // MARK: 백그라운드 작업 중단·상세

    /// [중단]은 그 작업을 띄운 요청의 요청자 또는 방장만
    func canStop(_ t: BackgroundTask) -> Bool {
        isOwner || t.requesterId == me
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

    func retry(_ requestId: Int) {
        Task { try? await req("retry", ["requestId": .number(Double(requestId))]) }
    }

    // MARK: 캡처가 쓰는 화면 조작

    func setAllDiffs(open: Bool) {
        // 코드 카드 diff 는 key 가 카드 id 다
        if open { openDiffs.set(cardKeys, open: true) } else { openDiffs.closeAll() }
    }

    func scroll(_ kind: ScrollRequest.Kind) {
        scrollSerial += 1
        scrollRequest = ScrollRequest(kind: kind, serial: scrollSerial)
    }

    // MARK: 채팅 항목 만들기(room.js renderMessages 와 같은 순서)

    /// follow 가 false 면 version 을 올리지 않는다(이전 기록을 앞에 붙일 때 채팅이 맨 아래로 따라가지 않게)
    private func rebuild(follow: Bool = true) {
        let out = builder.build(messages, now: { Date().timeIntervalSince1970 * 1000 })
        items = out.items
        rows = out.rows
        rowIndex = out.rowIndex
        selection.prune()
        if out.background != background { background = out.background }
        if follow { version += 1 }
    }

    // MARK: 답 글 서식

    /// 답 글 조각(key)을 이어진 글·블록으로 서식 입힌 값. 같은 조각은 한 번만 만든다(조각 내용은 key 가 같으면 같다)
    /// ponytail: 방을 떠날 때까지 쌓인다(방 메시지 글 한 벌 크기). 커지면 줄 기준으로 거를 것
    func flowPieces(_ key: String, _ blocks: [MarkdownBlock]) -> [FlowPiece] {
        if let p = flowCache[key] { return p }
        let p = FlowPiece.make(blocks)
        flowCache[key] = p
        return p
    }
}

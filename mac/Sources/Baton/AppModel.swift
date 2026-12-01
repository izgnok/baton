import AppKit
import Foundation
import Observation

enum Screen: Equatable {
    case starting
    case needNode
    case login(serverUrl: String)
    case rooms
    case room(id: Int, tab: String, preview: String?)
}

struct ClaudeStatus: Equatable {
    var loggedIn = false
    var email: String?
    var orgName: String?
    var subscriptionType: String?

    init(_ j: JSON) {
        loggedIn = j["loggedIn"]?.bool ?? false
        email = j["email"]?.string
        orgName = j["orgName"]?.string
        subscriptionType = j["subscriptionType"]?.string
    }
}

struct UsageState: Equatable {
    var fiveHour: UsageWindow?
    var sevenDay: UsageWindow?
    var updatedAt: Double?

    init?(_ j: JSON?) {
        guard let j, case .object = j else { return nil }
        fiveHour = UsageWindow(j["fiveHour"])
        sevenDay = UsageWindow(j["sevenDay"])
        updatedAt = j["updatedAt"]?.number
    }
}

struct UpdateState: Equatable {
    var count = 0
    var subjects: [String] = []
    var serverMismatch = false
    /// 소스는 최신인데 앱이 예전 커밋으로 빌드돼 있어 다시 빌드가 필요함
    var rebuild = false
    var available: Bool { count > 0 || rebuild }

    init() {}

    init(_ j: JSON?) {
        count = j?["count"]?.int ?? 0
        subjects = j?["subjects"]?.array?.compactMap(\.string) ?? []
        serverMismatch = j?["serverMismatch"]?.bool ?? false
        rebuild = j?["rebuild"]?.bool ?? false
    }
}

/// 승인 기다리는 중인 요청(run.approval)
struct ApprovalWait: Equatable {
    var userName: String
    var toolName: String
}

extension JSON {
    var number: Double? { if case .number(let v) = self { v } else { nil } }
}

@MainActor @Observable
final class AppModel {
    var screen: Screen = .starting
    var user: JSON?
    var claude: ClaudeStatus?
    var usage: UsageState?
    var update = UpdateState()
    var connected = true
    var coreDown = false
    /// 코어를 띄우지 못했거나 계속 죽을 때 띠에 보일 문구
    var coreMessage: String?
    var loginNotice: String?
    let toasts = ToastModel()
    /// 방 목록(listRooms 응답). 사이드바와 홈이 이것을 보여 준다. 읽을 때마다 `roomsStamp` 가 올라간다
    private(set) var roomList: JSON?
    private(set) var roomsStamp = 0
    /// 마지막 방 목록 읽기가 실패했다(빈 목록과 구분)
    private(set) var roomListFailed = false
    /// 사이드바 열림. 이 맥에 기억한다(캡처 중에는 저장하지 않고 늘 열어 둔다)
    var sidebarOpen: Bool = AppModel.savedSidebarOpen {
        didSet { if !AppModel.capturing { UserDefaults.standard.set(sidebarOpen, forKey: "sidebarOpen") } }
    }
    var roomNames: [Int: String] = [:]
    /// 답을 기다리는 승인 질문(맨 앞이 지금 뜬 시트)
    private(set) var approvals: [ApprovalRequest] = []
    /// 이 맥에서 도는 실행의 Claude 선택 창 질문(채팅 안 질문 카드가 tool_use id 로 찾는다)
    private(set) var questions: [ApprovalRequest] = []
    /// 업데이트 적용 중(띠·시트 버튼이 함께 쓴다)
    var updating = false
    /// 지금 열린 시트(승인 창 제외). 시트가 trackSheet 로 알려 온다
    private(set) var activeSheet: SheetKind = .none
    /// [자세히] 시트 열림
    var showUpdateDetail = false
    /// 입력·확인 시트가 열려 있어 승인 창이 기다리는 중(띠가 알린다)
    var approvalBlocked: Bool {
        !approvals.isEmpty && approvalPresenter.window == nil && SheetPolicy.onApproval(open: activeSheet) == .waitWithBanner
    }
    /// 방별 승인 대기(방 화면이 열리기 전에 온 알림도 놓치지 않는다). roomId → requestId → 대기 정보
    var roomApprovals: [Int: [Int: ApprovalWait]] = [:]
    /// 방 목록 첫 읽기가 끝났는지(캡처가 기다린다)
    var roomsLoaded = false
    var claudeLoaded = false
    /// 설정의 [이 맥에서 서버 실행] 스위치(코어의 config.hostServer)
    var hostServerOn = false
    let serverHost = ServerHost(home: AppModel.homeDir)

    @ObservationIgnored private var client: CoreClient?
    @ObservationIgnored private var restart = RestartPolicy()
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopping = false
    @ObservationIgnored private var nodePath: String?
    @ObservationIgnored private var loginPath: String?
    @ObservationIgnored private var capture: CaptureDriver?
    @ObservationIgnored private var hostAutoStarted = false
    @ObservationIgnored private var roomsReload: Task<Void, Never>?
    @ObservationIgnored private var roomsReadSeq = 0
    @ObservationIgnored private var signalSources: [DispatchSourceSignal] = []
    @ObservationIgnored let approvalPresenter = ApprovalPresenter()
    /// 지금 열린 방 화면(캡처가 화면 조작을 넘긴다)
    @ObservationIgnored weak var currentRoom: RoomModel?
    /// 최근에 연 방 모델(최근 순, 최대 roomCacheLimit). 다시 들어가면 기억한 채팅을 바로 보여 주고 뒤에서 최신으로 맞춘다
    @ObservationIgnored private var roomModels: [RoomModel] = []
    private static let roomCacheLimit = 6

    /// 지금 그 방 화면이 떠 있는지
    func isShowing(_ id: Int) -> Bool { (roomModels.first { $0.roomId == id }?.shownViews ?? 0) > 0 }

    /// 방 화면이 쓸 모델: 기억한 게 있으면 그것, 없으면 새로 만들어 기억한다.
    /// 다시 들어올 때만 탭·stick 을 맞춘다. 이미 떠 있는 방이면(토스트·⌘\ 로 상위 화면이 다시 그려져 RoomView 가 다시 만들어질 때) 건드리지 않는다
    func roomModel(_ id: Int, tab: String) -> RoomModel {
        if let i = roomModels.firstIndex(where: { $0.roomId == id }) {
            let m = roomModels[i]
            guard m.shownViews == 0 else { return m }
            roomModels.remove(at: i)
            m.tab = tab
            m.stick = true // 화면이 맨 위에서 시작하는 순간 이전 기록을 더 부르지 않게(맨 아래로 갈 것)
            roomModels.insert(m, at: 0)
            return m
        }
        let m = RoomModel(roomId: id, app: self, tab: tab)
        roomModels.insert(m, at: 0)
        if roomModels.count > Self.roomCacheLimit { roomModels.removeLast() }
        return m
    }

    /// 나간·삭제된 방은 기억에서 지운다
    func forgetRoom(_ id: Int) {
        roomModels.removeAll { $0.roomId == id }
        sideChats.removeValue(forKey: id)?.discard()
    }

    /// 방마다 사이드 채팅 하나(앱이 켜져 있는 동안만, 방 모델 기억과 따로)
    var sideChats: [Int: SideChatModel] = [:]

    static let defaultHome = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".baton")

    static var capturing: Bool { ProcessInfo.processInfo.environment["BATON_SCREENSHOT"] != nil }
    private static var savedSidebarOpen: Bool {
        capturing ? true : UserDefaults.standard.object(forKey: "sidebarOpen") as? Bool ?? true
    }

    static var homeDir: URL {
        ProcessInfo.processInfo.environment["BATON_HOME"].map { URL(fileURLWithPath: $0) } ?? defaultHome
    }

    static var logPath: String { "~/.baton/core.log" }

    /// 앱이 쓰는 소스 폴더. 환경 변수가 있으면 그것이 먼저
    static var sourceRoot: String? {
        ProcessInfo.processInfo.environment["BATON_SOURCE"] ?? Bundle.main.object(forInfoDictionaryKey: "BatonSource") as? String
    }

    init() {
        if let dir = ProcessInfo.processInfo.environment["BATON_SCREENSHOT"], !dir.isEmpty {
            capture = CaptureDriver(dir: URL(fileURLWithPath: dir), app: self)
        }
        serverHost.notify = { [weak self] in self?.toast($0) }
        // SIGTERM·SIGINT 로 끌 때도 정상 종료(willTerminate)를 거쳐 서버를 정리한다
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { NSApp.terminate(nil) }
            src.resume()
            signalSources.append(src)
        }
        NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.shutdown() }
        }
    }

    /// 창이 뜬 뒤 불린다(캡처 모드는 창 크기를 맞춘다)
    func windowReady() { capture?.prepareWindow() }

    // MARK: 코어 시작·재시작

    func start() async {
        guard !started else { return }
        started = true
        let found = await Task.detached { (NodeLocator.findNode(), NodeLocator.loginPATH()) }.value
        guard let node = found.0 else {
            screen = .needNode
            return
        }
        nodePath = node
        loginPath = found.1
        startCore()
    }

    /// 안내 화면의 [다시 확인]
    func retryNode() {
        started = false
        screen = .starting
        Task { await start() }
    }

    private func startCore() {
        guard let node = nodePath else { return }
        guard let source = Self.sourceRoot, FileManager.default.fileExists(atPath: "\(source)/app/main/core.js") else {
            coreMessage = "앱 소스 폴더를 찾지 못했어요"
            coreDown = true
            return
        }
        var env: [String: String] = [:]
        if let p = loginPath { env["PATH"] = p }
        for key in ["BATON_HOME", "BATON_SCREENSHOT"] {
            if let v = ProcessInfo.processInfo.environment[key] { env[key] = v }
        }
        // 이 앱을 빌드한 커밋. 서버 관리 프로그램이 소스를 먼저 받아 둬도 다시 빌드가 필요한지 코어가 안다
        if let commit = Bundle.main.object(forInfoDictionaryKey: "BatonCommit") as? String, commit != "unknown" {
            env["BATON_APP_COMMIT"] = commit
        }
        let c = CoreClient(CoreLaunch(
            executable: URL(fileURLWithPath: node),
            arguments: ["\(source)/app/main/core.js"],
            environment: env,
            logURL: Self.homeDir.appendingPathComponent("core.log")))
        c.onExit = { [weak self] status in
            Task { @MainActor in self?.coreExited(c, status) }
        }
        do { try c.start() } catch {
            coreMessage = "코어를 시작하지 못했어요"
            coreDown = true
            return
        }
        client = c
        coreDown = false
        coreMessage = nil
        Task { for await e in c.events { handle(e) } }
        Task { await bootstrap() }
    }

    private func coreExited(_ c: CoreClient, _ status: Int32) {
        guard c === client, !stopping else { return }
        client = nil
        connected = false
        if restart.shouldRestart(at: Date()) {
            Task {
                try? await Task.sleep(for: .milliseconds(500))
                startCore()
            }
        } else {
            coreMessage = nil
            coreDown = true
        }
    }

    func shutdown() {
        stopping = true
        client?.stop()
        serverHost.stop(wait: true)
    }

    /// 설정 스위치. 저장하고 서버를 켜거나 끈다
    func setHostServer(_ on: Bool) {
        hostServerOn = on
        Task { _ = try? await call("setHostServer", .object(["on": .bool(on)])) }
        if on { startServer() } else { serverHost.stop() }
    }

    private func startServer() {
        guard capture == nil else { return } // 캡처 모드에서는 서버를 띄우지 않는다
        guard let node = nodePath else { toast("서버를 켜려면 Node.js가 필요해요"); return }
        guard let source = Self.sourceRoot, FileManager.default.fileExists(atPath: "\(source)/server/src/supervisor.js") else {
            toast("서버 소스 폴더를 찾지 못했어요")
            return
        }
        serverHost.start(node: node, source: URL(fileURLWithPath: source), loginPath: loginPath)
    }

    /// 사용량 새로고침 버튼: 1분 제한 없이 바로 다시 읽는다(실패하면 토스트)
    func refreshUsage() async {
        if let u = try? await call("refreshUsage", timeout: .seconds(60), toast: false) { usage = UsageState(u) }
        else { toast("사용량을 읽지 못했어요. 잠시 뒤 다시 해 주세요") }
    }

    /// 코어가 뜬 뒤 처음 읽을 것: 사용량·업데이트(기다리지 않음)와 로그인 상태
    private func bootstrap() async {
        Task {
            if let u = try? await call("getUsage", toast: false) { usage = UsageState(u) }
        }
        Task {
            if let u = try? await call("checkUpdate", toast: false) { update = UpdateState(u) }
        }
        guard let cfg = try? await call("getConfig", toast: false) else { return }
        user = cfg["user"].flatMap { if case .object = $0 { $0 } else { nil } }
        connected = true
        hostServerOn = cfg["hostServer"]?.bool ?? false
        if hostServerOn && !hostAutoStarted {
            hostAutoStarted = true
            startServer()
        }
        // 캡처 모드는 장면이 화면을 정한다
        guard capture == nil else { return }
        if cfg["loggedIn"]?.bool == true { screen = .rooms; reloadRooms() }
        else { screen = .login(serverUrl: cfg["serverUrl"]?.string ?? "http://localhost:4310") }
    }

    // MARK: 코어 호출

    /// 코어 기능 호출. 실패하면 오류 코드를 문구로 바꿔 토스트로 알리고(toast: false 면 알리지 않음) 다시 던진다
    @discardableResult
    func call(_ name: String, _ args: JSON = .object([:]), timeout: Duration? = .seconds(120), toast showToast: Bool = true) async throws -> JSON {
        guard let client else { throw CoreError.notRunning }
        do {
            return try await client.call(name, args, timeout: timeout)
        } catch {
            if showToast { toast(Self.message(error)) }
            throw error
        }
    }

    static func message(_ error: Error) -> String {
        switch error as? CoreError {
        case .remote(let code): Format.errorText(code)
        case .timeout: "응답이 없어요. 잠시 뒤 다시 해 주세요"
        default: "앱 코어와 연결이 끊겨 있어요"
        }
    }

    func toast(_ text: String) { toasts.show(text) }

    // MARK: 알림

    private func handle(_ e: CoreEvent) {
        let p = e.payload
        switch e.name {
        case "rooms:event":
            let type = p["type"]?.string
            let roomId = p["roomId"]?.int ?? p["state"]?["room"]?["id"]?.int ?? p["message"]?["roomId"]?.int
            if let roomId {
                // 열린 방에는 바로 넘긴다. 개수 변화(onChange)로 넘기면 꺼낼 때마다 0 으로 돌아가 1→0→1 이 같은 값으로 보여
                // 알림(예: 실행 끝남)이 다음 알림이 올 때까지 묶여 있었다
                if let room = currentRoom, room.roomId == roomId { room.ingest([e]) }
                else if let room = roomModels.first(where: { $0.roomId == roomId }) { room.ingest([e]) } // 기억한 방도 계속 맞춰 둔다
            }
            if let roomId { trackApproval(type: type, roomId: roomId, p) }
            if type == "room.state" {
                // 이름은 바로 맞추고, 목록(마지막 활동 순서)은 묶어서 한 번 다시 읽는다
                if let id = p["state"]?["room"]?["id"]?.int, let name = p["state"]?["room"]?["name"]?.string, roomNames[id] != name { roomNames[id] = name }
                reloadRooms()
            } else if type == "room.delete" || type == "rooms.changed" || type == "places.changed" {
                if type == "room.delete", let roomId, currentRoom?.roomId != roomId { forgetRoom(roomId) }
                reloadRooms()
            } else if type == "local.worktreesKept" {
                let kept = (p["kept"]?.array ?? []).map { PanelText.Kept(name: $0["name"]?.string ?? "", reason: $0["reason"]?.string ?? "") }
                toast(PanelText.keptWorktreesNote(kept))
            }
        case "side:event", "side:done":
            // 지금 사이드 채팅의 것만(새로 연 뒤 늦게 온 앞 사이드 채팅 알림은 버린다)
            guard let rid = p["roomId"]?.int, let s = sideChats[rid], s.sideId == p["sideId"]?.string else { break }
            if e.name == "side:event" { s.ingest(p["event"] ?? .null) } else { s.finish(ok: p["ok"]?.bool == true, error: p["error"]?.string) }
        case "approval:ask":
            guard let r = ApprovalRequest(p) else { break }
            if r.isQuestion {
                questions.append(r)
                // 다른 방을 보고 있으면 알린다(카드는 그 방 채팅 안에 있다)
                if currentRoom?.roomId != r.roomId { toast("‘\(r.roomId.flatMap { roomNames[$0] } ?? "방")’에서 Claude가 질문했어요") }
            } else {
                approvals.append(r)
                approvalPresenter.sync(self)
            }
            if let rid = r.roomId, roomNames[rid] == nil { reloadRooms() }
        case "approval:close":
            let rid = p["requestId"]?.int
            approvals.removeAll { $0.requestId == rid }
            questions.removeAll { $0.requestId == rid }
            approvalPresenter.sync(self)
        case "conn:status":
            connected = p["connected"]?.bool ?? true
            if p["reason"]?.string == "UNAUTHENTICATED" {
                connected = true
                Task { await forceLogout(notice: Format.errorText("UNAUTHENTICATED")) }
            }
        case "usage":
            usage = UsageState(p)
        case "update":
            update = UpdateState(p)
        case "claude:update":
            // Claude Code 자동 업데이트 결과
            if p["updated"]?.bool == true {
                let v = p["after"]?.string ?? ""
                toast(p["reason"]?.string == "outdated" ? "Claude Code를 \(v)으로 업데이트했어요. 다시 보내 주세요" : "Claude Code를 \(v)으로 업데이트했어요")
            } else if p["reason"]?.string == "outdated" {
                toast(p["ok"]?.bool == true ? "Claude Code가 이미 최신이에요. 다시 보내 주세요" : "Claude Code를 업데이트하지 못했어요. 터미널에서 claude update 를 실행해 주세요")
            }
        case "relaunch":
            MacActions.relaunch()
        case "capture:shot":
            capture?.shot(p)
        case "capture:done":
            capture?.done(ok: p["ok"]?.bool ?? false)
        default:
            break
        }
    }

    /// run.approval 알림과, 끝난 요청의 대기 표시 지우기
    private func trackApproval(type: String?, roomId: Int, _ p: JSON) {
        switch type {
        case "run.approval":
            guard let rid = p["requestId"]?.int else { return }
            if p["state"]?.string == "pending" {
                roomApprovals[roomId, default: [:]][rid] = ApprovalWait(userName: p["userName"]?.string ?? "", toolName: p["toolName"]?.string ?? "")
            } else if roomApprovals[roomId]?[rid] != nil { // 없는 항목을 지워도 사전 첨자 쓰기는 화면에 알린다
                roomApprovals[roomId]?[rid] = nil
            }
        case "message.new", "message.update":
            if let m = p["message"], m["kind"]?.string == "claude_request", m["status"]?.string != "running", let id = m["id"]?.int,
               roomApprovals[roomId]?[id] != nil {
                roomApprovals[roomId]?[id] = nil
            }
        default:
            break
        }
    }

    // MARK: 로그인·로그아웃·화면

    /// 코어가 직접 로그인한 경우(캡처)처럼 앱이 사용자 정보를 모를 때 채운다
    func ensureUser() async {
        guard user == nil, let cfg = try? await call("getConfig", toast: false) else { return }
        user = cfg["user"].flatMap { if case .object = $0 { $0 } else { nil } }
    }

    func authenticate(signup: Bool, serverUrl: String, email: String, password: String, name: String) async throws {
        var args: [String: JSON] = ["serverUrl": .string(serverUrl), "email": .string(email), "password": .string(password)]
        if signup { args["name"] = .string(name) }
        user = try await call(signup ? "signup" : "login", .object(args), toast: false)
        loginNotice = nil
        screen = .rooms
        reloadRooms()
    }

    func logout() async { await signOut(notice: nil) }

    /// notice 가 있으면 서버가 끊은 것(로그인 화면에 안내하고 실패 토스트는 띄우지 않는다)
    private func forceLogout(notice: String) async { await signOut(notice: notice) }

    private func signOut(notice: String?) async {
        _ = try? await call("logout", toast: notice == nil)
        user = nil
        claude = nil
        loginNotice = notice
        clearRooms()
        let cfg = try? await call("getConfig", toast: false)
        screen = .login(serverUrl: cfg?["serverUrl"]?.string ?? "http://localhost:4310")
    }

    func refreshClaude() async {
        if let j = try? await call("claudeStatus", toast: false) { claude = ClaudeStatus(j) }
        else { claude = ClaudeStatus(.object(["loggedIn": .bool(false)])) }
        claudeLoaded = true
    }

    func openRoom(_ id: Int) {
        screen = .room(id: id, tab: "repos", preview: nil)
    }

    func checkUpdate() async {
        guard let j = try? await call("checkUpdate") else { return }
        update = UpdateState(j)
        if !update.available { toast("최신 버전이에요") }
    }

    /// 업데이트 적용. 실패 문구는 call 이 토스트로 알린다
    func applyUpdate() async {
        updating = true
        defer { updating = false }
        _ = try? await call("applyUpdate", timeout: nil)
    }

    func sheetOpened(_ kind: SheetKind) { activeSheet = kind }

    /// 시트가 닫히면 기다리던 승인 창을 띄운다
    func sheetClosed(_ kind: SheetKind) {
        guard activeSheet == kind else { return }
        activeSheet = .none
        approvalPresenter.sync(self)
    }

    /// 읽기만 하는 시트를 닫는다(승인 요청이 왔을 때)
    func closeReadOnlySheet() {
        switch activeSheet {
        case .update: showUpdateDetail = false
        default: break
        }
    }

    /// 질문 카드의 [제출](answers: 질문 문구 → 답 글)·[건너뛰기](nil)
    func answerQuestion(_ r: ApprovalRequest, answers: [String: String]?) {
        questions.removeAll { $0.id == r.id }
        var args: [String: JSON] = ["id": .string(r.id), "decision": .string(answers == nil ? "deny" : "allow")]
        if let answers { args["answers"] = .object(answers.mapValues { .string($0) }) }
        Task { _ = try? await call("answerApproval", .object(args), toast: false) }
    }

    /// 승인 시트의 [허용]·[거부]
    func answerApproval(_ r: ApprovalRequest, allow: Bool) {
        approvals.removeAll { $0.id == r.id }
        approvalPresenter.sync(self)
        Task { _ = try? await call("answerApproval", .object(["id": .string(r.id), "decision": .string(allow ? "allow" : "deny")]), toast: false) }
    }

    // MARK: 방 목록

    /// 방 목록을 다시 읽는다. 100ms 안에 여러 번 불려도(알림·화면 동작이 겹친다) 한 번만 읽는다
    func reloadRooms() {
        roomsReload?.cancel()
        roomsReload = Task {
            try? await Task.sleep(for: .milliseconds(100))
            guard !Task.isCancelled else { return }
            await readRooms()
        }
    }

    private func readRooms() async {
        roomsReadSeq += 1
        let seq = roomsReadSeq
        let j = try? await call("listRooms")
        guard seq == roomsReadSeq else { return } // 더 나중에 시작한 읽기가 있으면 이 응답(옛 목록)은 버린다
        if let j {
            roomList = j
            roomListFailed = false
            // 승인 시트 부제가 쓰는 이름. 통째로 한 번 대입한다
            var names = roomNames
            for r in j["rooms"]?.array ?? [] {
                if let id = r["id"]?.int, let name = r["name"]?.string { names[id] = name }
            }
            roomNames = names
        } else {
            roomListFailed = true
        }
        roomsStamp += 1
        roomsLoaded = true
    }

    /// 로그아웃하면 이전 사용자의 방 목록을 비운다(진행 중인 읽기 응답도 버린다)
    private func clearRooms() {
        roomsReload?.cancel()
        roomsReadSeq += 1
        roomList = nil
        roomListFailed = false
        roomNames = [:]
        roomsLoaded = false
    }
}

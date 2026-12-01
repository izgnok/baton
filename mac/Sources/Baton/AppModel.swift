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
    var roomList: JSON?
    var roomsStamp = 0
    /// 마지막 방 목록 읽기가 실패했다(빈 목록과 구분)
    var roomListFailed = false
    /// 사이드바 열림. 이 맥에 기억한다(캡처 중에는 저장하지 않고 늘 열어 둔다)
    var sidebarOpen: Bool = AppModel.savedSidebarOpen {
        didSet { if !AppModel.capturing { UserDefaults.standard.set(sidebarOpen, forKey: "sidebarOpen") } }
    }
    var roomNames: [Int: String] = [:]
    /// 답을 기다리는 승인 질문(맨 앞이 지금 뜬 시트)
    var approvals: [ApprovalRequest] = []
    /// 이 맥에서 도는 실행의 Claude 선택 창 질문(채팅 안 질문 카드가 tool_use id 로 찾는다)
    var questions: [ApprovalRequest] = []
    /// 업데이트 적용 중(띠·시트 버튼이 함께 쓴다)
    var updating = false
    /// 지금 열린 시트(승인 창 제외). 시트가 trackSheet 로 알려 온다
    var activeSheet: SheetKind = .none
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

    @ObservationIgnored var client: CoreClient?
    @ObservationIgnored var restart = RestartPolicy()
    @ObservationIgnored var started = false
    @ObservationIgnored var stopping = false
    @ObservationIgnored var nodePath: String?
    @ObservationIgnored var loginPath: String?
    @ObservationIgnored var capture: CaptureDriver?
    @ObservationIgnored var hostAutoStarted = false
    @ObservationIgnored var roomsReload: Task<Void, Never>?
    @ObservationIgnored var roomsReadSeq = 0
    @ObservationIgnored private var signalSources: [DispatchSourceSignal] = []
    @ObservationIgnored let approvalPresenter = ApprovalPresenter()
    /// 지금 열린 방 화면(캡처가 화면 조작을 넘긴다)
    @ObservationIgnored weak var currentRoom: RoomModel?
    /// 최근에 연 방 모델(최근 순, 최대 roomCacheLimit). 다시 들어가면 기억한 채팅을 바로 보여 주고 뒤에서 최신으로 맞춘다
    @ObservationIgnored var roomModels: [RoomModel] = []
    /// 기억에서 밀려난 방의 쓰다 만 입력 글(앱이 켜져 있는 동안만). 다시 열면 입력칸에 돌려놓는다
    @ObservationIgnored var drafts: [Int: String] = [:]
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
}

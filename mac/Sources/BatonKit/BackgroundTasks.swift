import Foundation

/// Claude 가 백그라운드로 돌린 셸·서브에이전트 하나(오른쪽 패널 아래 "백그라운드 작업" 칸)
public struct BackgroundTask: Equatable, Sendable, Identifiable {
    public enum Status: String, Equatable, Sendable {
        case running, completed, stopped, failed

        /// task_notification·task_updated 의 status 문자열. 모르는 값은 끝남으로 본다
        static func ended(_ raw: String?) -> Status {
            switch raw {
            case "stopped", "killed", "cancelled", "canceled": .stopped
            case "failed", "error": .failed
            default: .completed
            }
        }
    }

    /// background_tasks_changed·task_started 에 실려 오는 작업 한 건
    public struct Item: Equatable, Sendable {
        public var id: String
        public var name: String
        public var agent: Bool
        public var type: String
        public var detail: String
        public var toolUseId: String?
        public var ambient: Bool
        public init(id: String, name: String, agent: Bool, type: String = "", detail: String = "", toolUseId: String? = nil, ambient: Bool = false) {
            self.id = id
            self.name = name
            self.agent = agent
            self.type = type
            self.detail = detail
            self.toolUseId = toolUseId
            self.ambient = ambient
        }
    }

    public var id: String
    public var name: String
    public var agent: Bool
    /// 이 작업을 처음 알게 된(서버가 받은) 시각 ms. 지난 시간을 이 값으로 잰다
    public var startedAt: Double
    /// task_type(local_bash·local_agent 등)
    public var type: String
    /// 전체 설명(명령 원문 또는 서브에이전트 지시문의 요약)
    public var detail: String
    public var toolUseId: String?
    public var status: Status
    /// 끝났을 때 task_notification 의 요약
    public var summary: String?
    /// 사용자가 시킨 게 아니라 Claude 가 알아서 띄운 상주 작업(monitor 등)
    public var ambient: Bool
    /// 끝난 시각 ms(알림이 와서 안 때만. 요청이 끝나 한꺼번에 끝낸 것으로 친 건 nil)
    public var endedAt: Double?
    /// 이 작업이 속한 요청 id(화면이 [중단]·출력 읽기를 그 요청으로 보낸다)
    public var requestId: Int = 0
    /// 그 요청을 보낸 사람 id([중단]은 요청자 또는 방장만)
    public var requesterId: Int?

    public init(id: String, name: String, agent: Bool, startedAt: Double, running: Bool = true, type: String = "", detail: String = "",
                toolUseId: String? = nil, status: Status? = nil, summary: String? = nil, ambient: Bool = false) {
        self.id = id
        self.name = name
        self.agent = agent
        self.startedAt = startedAt
        self.type = type
        self.detail = detail
        self.toolUseId = toolUseId
        self.status = status ?? (running ? .running : .completed)
        self.summary = summary
        self.ambient = ambient
    }

    public var running: Bool { status == .running }

    /// 서브에이전트면 "서브에이전트 · 이름"
    public var title: String {
        let n = name.isEmpty ? "이름 없는 작업" : name
        return agent ? "서브에이전트 · \(n)" : n
    }

    public var isAgent: Bool { type == "local_agent" || (type.isEmpty && agent) }

    /// 중간 출력을 읽을 수 있나. Claude Code 의 get_task_output 은 셸·Monitor 작업만 받는다(서브에이전트는 오류)
    public var outputReadable: Bool { !isAgent }

    /// "명령"·"서브에이전트"·"기타"
    public var kindLabel: String {
        if isAgent { return "서브에이전트" }
        return type == "local_bash" ? "명령" : "기타"
    }

    /// 상세 시트의 지난 시간: 진행 중이면 지금까지, 끝났으면 시작~끝. 끝난 시각을 모르면 nil
    public func elapsedText(now: Double) -> String? {
        let end = running ? now : endedAt
        return end.map { RunProgress.elapsedText(Int((($0 - startedAt) / 1000).rounded())) }
    }

    /// "진행 중"·"끝남"·"멈춤"·"실패"
    public var statusLabel: String {
        switch status {
        case .running: "실행 중"
        case .completed: "완료"
        case .stopped: "중단됨"
        case .failed: "실패"
        }
    }
}

/// 한 요청의 이벤트에서 백그라운드 작업 목록을 만든다(화면과 무관한 순수 함수)
public enum BackgroundTasks {
    /// 시작 순서대로. 요청이 끝났으면(requestRunning false) 아직 돌던 작업도 모두 끝난 것으로 본다
    public static func build(_ events: [RunEvent], requestRunning: Bool) -> [BackgroundTask] {
        var order: [String] = []
        var tasks: [String: BackgroundTask] = [:]
        func add(_ i: BackgroundTask.Item, at: Double) {
            if var t = tasks[i.id] {
                if !i.name.isEmpty { t.name = i.name }
                if !i.type.isEmpty { t.type = i.type }
                if !i.detail.isEmpty { t.detail = i.detail }
                t.toolUseId = t.toolUseId ?? i.toolUseId
                t.agent = t.agent || i.agent
                t.ambient = t.ambient || i.ambient
                tasks[i.id] = t
            } else {
                order.append(i.id)
                tasks[i.id] = BackgroundTask(id: i.id, name: i.name, agent: i.agent, startedAt: at, type: i.type, detail: i.detail, toolUseId: i.toolUseId, ambient: i.ambient)
            }
        }
        for e in events {
            switch e.kind {
            case .bgStart(let id, let name, let agent, let type, let detail, let toolUseId):
                add(.init(id: id, name: name, agent: agent, type: type, detail: detail, toolUseId: toolUseId), at: e.at)
            case .bgEnd(let id, let status, let summary):
                // 알림이 멈춤·실패를 알려 준 뒤에 오는 "끝남" 갱신이 그 구분을 덮지 않는다
                if let t = tasks[id], t.status == .running || status != .completed {
                    if t.status == .running { tasks[id]?.endedAt = e.at }
                    tasks[id]?.status = status
                }
                if let summary { tasks[id]?.summary = summary }
            case .bgList(let items):
                // 목록에 없는 건 끝난 것. 이미 끝난 작업을 목록이 되살리지는 않는다
                let now = Set(items.map(\.id))
                for i in items where tasks[i.id] == nil || tasks[i.id]?.running == true { add(i, at: e.at) }
                for id in order where !now.contains(id) && tasks[id]?.running == true { tasks[id]?.status = .completed; tasks[id]?.endedAt = e.at }
            default:
                break
            }
        }
        return order.compactMap { id in
            guard var t = tasks[id] else { return nil }
            if !requestRunning, t.running { t.status = .completed }
            return t
        }
    }

    /// 요청별 작업 목록을 모아 칸에 보일 목록으로: 돌고 있는 작업은 모두, 끝난 작업은 가장 최근에 작업이 있었던 요청의 것만
    public static func visible(perRequest: [[BackgroundTask]]) -> [BackgroundTask] {
        let running = perRequest.flatMap { $0.filter(\.running) }
        let lastEnded = perRequest.last { !$0.isEmpty }?.filter { !$0.running } ?? []
        return running + lastEnded
    }

    /// 답 나누기 공지: "백그라운드 작업 완료 · 이름"(중단됨·실패는 그 말로)
    public static func noticeText(name: String, status: BackgroundTask.Status) -> String {
        let verb = switch status {
        case .stopped: "중단됨"
        case .failed: "실패"
        default: "완료"
        }
        return name.isEmpty ? "백그라운드 작업 \(verb)" : "백그라운드 작업 \(verb) · \(name)"
    }

    /// 도구 입력에서 뽑은 전체 설명: 같은 도구 호출 id 의 명령(command) 또는 서브에이전트 지시문(prompt), 없으면 작업이 알려 준 설명
    public static func fullDetail(_ task: BackgroundTask, events: [RunEvent]) -> String {
        if let uid = task.toolUseId {
            for e in events {
                guard case .toolUse(let id, _, let input) = e.kind, id == uid else { continue }
                for k in ["command", "prompt"] { if let s = input[k]?.string, !s.isEmpty { return s } }
            }
        }
        return task.detail
    }

    /// 끝난 작업 접힘 줄 "완료 n · m개 실패 ›". 실패가 없으면 "완료 n ›". 실패 부분만 따로 색을 입히려고 세 조각으로 나눈다
    public static func endedParts(_ n: Int, failed: Int, open: Bool) -> (head: String, failed: String?, tail: String) {
        ("완료 \(n)", failed > 0 ? "\(failed)개 실패" : nil, open ? "▾" : "›")
    }

    public static func endedLabel(_ n: Int, failed: Int, open: Bool) -> String {
        let p = endedParts(n, failed: failed, open: open)
        return p.failed.map { "\(p.head) · \($0) \(p.tail)" } ?? "\(p.head) \(p.tail)"
    }
}

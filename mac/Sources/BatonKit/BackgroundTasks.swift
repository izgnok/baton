import Foundation

/// Claude 가 백그라운드로 돌린 셸·서브에이전트 하나(오른쪽 패널 아래 "백그라운드 작업" 칸)
public struct BackgroundTask: Equatable, Sendable, Identifiable {
    /// background_tasks_changed 에 실려 오는 작업 한 건
    public struct Item: Equatable, Sendable {
        public var id: String
        public var name: String
        public var agent: Bool
        public init(id: String, name: String, agent: Bool) {
            self.id = id
            self.name = name
            self.agent = agent
        }
    }

    public var id: String
    public var name: String
    public var agent: Bool
    /// 이 작업을 처음 알게 된(서버가 받은) 시각 ms. 지난 시간을 이 값으로 잰다
    public var startedAt: Double
    public var running: Bool

    /// 서브에이전트면 "서브에이전트 · 이름"
    public var title: String {
        let n = name.isEmpty ? "이름 없는 작업" : name
        return agent ? "서브에이전트 · \(n)" : n
    }
}

/// 한 요청의 이벤트에서 백그라운드 작업 목록을 만든다(화면과 무관한 순수 함수)
public enum BackgroundTasks {
    /// 시작 순서대로. 요청이 끝났으면(requestRunning false) 아직 돌던 작업도 모두 끝난 것으로 본다
    public static func build(_ events: [RunEvent], requestRunning: Bool) -> [BackgroundTask] {
        var order: [String] = []
        var tasks: [String: BackgroundTask] = [:]
        func add(_ id: String, _ name: String, _ agent: Bool, at: Double) {
            if var t = tasks[id] {
                if !name.isEmpty { t.name = name }
                t.agent = t.agent || agent
                tasks[id] = t
            } else {
                order.append(id)
                tasks[id] = BackgroundTask(id: id, name: name, agent: agent, startedAt: at, running: true)
            }
        }
        for e in events {
            switch e.kind {
            case .bgStart(let id, let name, let agent):
                add(id, name, agent, at: e.at)
            case .bgEnd(let id):
                tasks[id]?.running = false
            case .bgList(let items):
                // 목록에 없는 건 끝난 것. 이미 끝난 작업을 목록이 되살리지는 않는다
                let now = Set(items.map(\.id))
                for i in items where tasks[i.id] == nil || tasks[i.id]?.running == true { add(i.id, i.name, i.agent, at: e.at) }
                for id in order where !now.contains(id) { tasks[id]?.running = false }
            default:
                break
            }
        }
        return order.compactMap { id in
            guard var t = tasks[id] else { return nil }
            if !requestRunning { t.running = false }
            return t
        }
    }

    /// 요청별 작업 목록을 모아 칸에 보일 목록으로: 돌고 있는 작업은 모두, 끝난 작업은 가장 최근에 작업이 있었던 요청의 것만
    public static func visible(perRequest: [[BackgroundTask]]) -> [BackgroundTask] {
        let running = perRequest.flatMap { $0.filter(\.running) }
        let lastEnded = perRequest.last { !$0.isEmpty }?.filter { !$0.running } ?? []
        return running + lastEnded
    }

    /// 칸 안 줄에 쓰는 이름(길면 말줄임은 화면이 한다)과 "종료됨 n개 ▸"
    public static func endedLabel(_ n: Int, open: Bool) -> String { "종료됨 \(n)개 \(open ? "▾" : "▸")" }
}

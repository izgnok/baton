import Foundation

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

// MARK: 메시지 → 채팅 항목·줄(room.js renderMessages 와 같은 순서)

/// 방 메시지를 채팅 항목·줄로 묶는다. 끝난 요청의 답 블록과 그 줄은 기억해 두고 다시 묶을 때 쓴다
struct ChatBuilder {
    struct Output {
        var items: [ChatItem]
        var rows: [ChatRow]
        /// 줄 id → 순서(채팅 고르기가 조각 순서를 정한다)
        var rowIndex: [String: Int]
        var background: [BackgroundTask]
    }

    /// 끝난 요청의 답 블록·백그라운드 작업·줄. 요청 상태·답 끝남·이벤트 수가 같으면 재사용한다
    private struct Entry {
        var status: String
        var answeredAt: Double?
        var events: Int
        var blocks: [(anchor: Int, item: ChatItem)]
        var bg: [BackgroundTask]
        /// 이 요청에서 주 에이전트가 보낸 마지막 할 일 목록
        var plan: [PlanItem]?
        /// 블록 id → 편 줄. 간격·할 일 붙임이 같을 때만 쓴다
        var rows: [String: (gap: CGFloat, plan: Bool, rows: [ChatRow])] = [:]
    }

    private var cache: [Int: Entry] = [:]
    /// 이벤트가 아직 없는 실행 중 요청을 처음 본 시각(ms). 진행 시간을 실행 시작부터 잰다
    private var runStartSeen: [Int: Double] = [:]

    init() {}

    /// [다시 보내기]로 옛 이벤트를 지운 요청: 실행 시작 시각을 다시 잰다
    mutating func forgetRun(_ requestId: Int) {
        runStartSeen[requestId] = nil
        cache[requestId] = nil // 묶기가 그 사이 한 번도 안 돌았으면 옛 답이 상태·이벤트 수가 같아 그대로 쓰인다
    }

    /// 방 메시지를 통째로 다시 읽었을 때: 끝난 요청의 기억을 모두 버린다(키가 같아도 내용이 다를 수 있다). 실행 시작 시각은 둔다
    mutating func resetCache() { cache = [:] }

    /// now: 지금 시각(ms). 이벤트가 아직 없는 실행 중 요청의 시작 시각으로 처음 한 번만 쓴다
    mutating func build(_ messages: [ChatMessage], now: () -> Double) -> Output {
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
        var plans: [Int: [PlanItem]] = [:]
        for m in requests {
            let evs = events[m.id] ?? []
            let entry: Entry
            if m.status != "running", let c = cache[m.id], c.status == m.status, c.answeredAt == m.answeredAt, c.events == evs.count {
                entry = c
            } else {
                let running = m.status == "running"
                let list = BackgroundTasks.build(evs.flatMap(\.run), requestRunning: running).map { t -> BackgroundTask in
                    var t = t
                    t.requestId = m.id
                    t.requesterId = m.userId
                    return t
                }
                // 지난 시간은 실행이 시작된(첫 이벤트가 온) 시각부터. 요청을 보낸 시각부터 재면 대기 시간이 들어간다
                let start = evs.first?.at ?? (running && m.answeredAt == nil ? runStart(m.id, now) : m.createdAt)
                let blocks = Self.claudeBlocks(m, evs, start: start)
                var plan: [PlanItem]?
                for (_, item) in blocks {
                    guard case .claude(_, _, _, let parts, _, _) = item else { continue }
                    let calls = parts.compactMap { p -> (name: String, input: JSON)? in if case .tool(_, _, let name, let input) = p { (name, input) } else { nil } }
                    if let p = PlanList.latest(calls) { plan = p }
                }
                entry = Entry(status: m.status, answeredAt: m.answeredAt, events: evs.count, blocks: blocks, bg: list, plan: plan)
                // 실행 중인 요청은 기억하지 않는다(다시 보낸 요청의 옛 값도 지운다)
                cache[m.id] = running ? nil : entry
            }
            bgPerRequest.append(entry.bg)
            if let p = entry.plan { plans[m.id] = p }
            for (anchor, block) in entry.blocks {
                blocksAfter[byId[anchor] == nil ? m.id : anchor, default: []].append(block)
            }
        }
        for k in cache.keys where byId[k] == nil { cache[k] = nil }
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
        // 할 일 목록은 요청의 마지막 블록에 붙인다.
        // 서브에이전트가 한 일은 .agent 안으로 옮겨져 있어, 블록 최상위 조각의 plan 호출이 곧 주 에이전트의 것이다
        var lastBlock: [Int: String] = [:]
        for item in out { if case .claude(let rid, _, _, _, _, _) = item { lastBlock[rid] = item.id } }
        // 같은 사람이 이어 보낸 메시지는 간격 4, 그 밖은 12(맨 위는 0)
        var rows: [ChatRow] = []
        rows.reserveCapacity(out.count * 2)
        for (i, item) in out.enumerated() {
            let gap: CGFloat = switch item {
            case _ where i == 0: 0
            case .human(_, let c), .request(_, let c, _): c ? 4 : 12
            case .claude, .notice: 12
            }
            guard case .claude(let rid, _, _, _, _, _) = item else { rows += ChatRow.rows(item, gap: gap); continue }
            let plan = lastBlock[rid] == item.id ? plans[rid] : nil
            // 끝난 요청의 블록은 편 줄도 기억한다
            if let c = cache[rid]?.rows[item.id], c.gap == gap, c.plan == (plan != nil) { rows += c.rows; continue }
            let r = ChatRow.rows(item, gap: gap, plan: plan)
            if cache[rid] != nil { cache[rid]?.rows[item.id] = (gap, plan != nil, r) }
            rows += r
        }
        let rowIndex = Dictionary(rows.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        return Output(items: out, rows: rows, rowIndex: rowIndex, background: BackgroundTasks.visible(perRequest: bgPerRequest))
    }

    private mutating func runStart(_ id: Int, _ now: () -> Double) -> Double {
        if let t = runStartSeen[id] { return t }
        let t = now()
        runStartSeen[id] = t
        return t
    }

    /// 요청 하나의 답을 끼워 넣은 글이 들어간 지점마다 나눈다(시간 순서). 0번은 요청 아래, k번은 k번째로 들어간 요청 아래(anchor)에 놓인다.
    /// 지금 단계 줄은 마지막 블록에만, 지난 시간은 그 블록이 시작된 시각(들어간 시각)부터 잰다. 코드 카드는 마지막 블록에.
    /// start: 0번 블록이 시작된 시각
    static func claudeBlocks(_ req: ChatMessage, _ events: [ParsedEvent], start: Double) -> [(anchor: Int, item: ChatItem)] {
        let cards = events.flatMap(\.cards)
        let model = events.filter { $0.parent == nil }.compactMap(\.model).first
        let run = events.flatMap(\.run)
        let running = req.status == "running"
        // 첫 답이 끝났고 백그라운드만 도는 중이면 진행 줄·live 묶음 없이 끝난 답처럼 둔다(답 끝남은 이벤트가 아니라 answeredAt 에만 남는다)
        let working = running && req.answeredAt == nil

        // 블록: 요청 아래(0번) + 끼워 넣은 요청이 들어갈 때마다 그 말풍선 아래 + 답이 끝난 뒤 백그라운드 작업이 끝날 때마다 같은 말풍선 아래(공지 줄이 맨 위)
        var anchors = [req.id]
        var since = [start]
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

        let entries = events.enumerated().flatMap { i, e in e.parts.map { (part: $0, parent: e.parent, seg: segOf[i]) } }
        let grouped = groupAgents(entries, part: { $0.part }, parent: { $0.parent })
        let finished = RunProgress.finishedToolIds(run)
        let secs = RunProgress.thinkingSeconds(run)
        var partsAt = anchors.indices.map { k -> [ClaudePart] in
            var parts = render(grouped.top.filter { $0.seg == k }, children: grouped.children, part: { $0.part }, running: running, finished: finished, seconds: secs)
            if let n = notices[k] { parts.insert(n, at: 0) }
            return parts
        }
        // 끝난 답에는, 이 답에서 outputs 에 쓴 시각화 파일 중 어느 블록의 글에도 `@outputs/…` 줄로 안 적은 것을 카드로 붙인다
        if !working { partsAt[partsAt.count - 1] += writtenVisuals(events.flatMap(\.parts), shown: partsAt.flatMap { $0 }, requestId: req.id) }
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

    /// 사이드 답 조각: 방 답(claudeBlocks)과 같은 서브에이전트 묶기·생각 시간 규칙(구간·공지·시각화 붙이기 없음)
    static func sideParts(_ events: [ParsedEvent], running: Bool) -> [ClaudePart] {
        let run = events.flatMap(\.run)
        let entries = events.flatMap { e in e.parts.map { (part: $0, parent: e.parent) } }
        let grouped = groupAgents(entries, part: { $0.part }, parent: { $0.parent })
        return render(grouped.top, children: grouped.children, part: { $0.part }, running: running,
                      finished: RunProgress.finishedToolIds(run), seconds: RunProgress.thinkingSeconds(run))
    }

    /// 서브에이전트 안에서 온 조각을 그 도구 카드(tool_use id)별로 모은다(부모를 모르는 조각은 최상위에 남는다)
    static func groupAgents<E>(_ entries: [E], part: (E) -> ClaudePart, parent: (E) -> String?) -> (top: [E], children: [String: [E]]) {
        let agentIds = Set(entries.compactMap { e -> String? in
            if case .tool(_, let id, let name, _) = part(e), RunProgress.isAgentTool(name) { id } else { nil }
        })
        return RunProgress.groupByParent(entries, parent: parent, parents: agentIds)
    }

    /// 서브에이전트 도구는 그 안에서 한 일을 품은 카드로, 생각 블록에는 걸린 시간을 붙인다(방 답·사이드 답 공용)
    static func render<E>(_ list: [E], children: [String: [E]], part: (E) -> ClaudePart, running: Bool, finished: Set<String>, seconds: [String: Int]) -> [ClaudePart] {
        list.map { e in
            switch part(e) {
            case .tool(let key, let id, let name, let input) where RunProgress.isAgentTool(name):
                return .agent(key: key, title: RunProgress.agentTitle(input), running: running && !finished.contains(id),
                              parts: render(children[id] ?? [], children: children, part: part, running: running, finished: finished, seconds: seconds))
            case .thinking(let key, let text, _):
                return .thinking(key: key, text: text, seconds: seconds[key])
            case let p:
                return p
            }
        }
    }

    /// 도구 줄 중 Write 로 outputs 에 쓴 시각화 파일(중복·이미 카드로 그린 것 제외)
    static func writtenVisuals(_ all: [ClaudePart], shown: [ClaudePart], requestId: Int) -> [ClaudePart] {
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

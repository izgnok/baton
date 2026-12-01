import Foundation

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
        createdAt = Self.number(j["createdAt"]) ?? 0
        answeredAt = Self.number(j["answeredAt"])
        event = kind == "claude_event" ? ParsedEvent(id: id, body: rawBody, at: createdAt) : nil
    }

    private static func number(_ j: JSON?) -> Double? { if case .number(let v)? = j { v } else { nil } }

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

/// 방 메시지 목록은 id 오름차순이다. 찾기·넣기를 이진 탐색으로(답이 흐를 때 이벤트마다 전체를 훑거나 정렬하지 않게)
extension [ChatMessage] {
    /// id 가 있거나 들어갈 자리
    func slot(of id: Int) -> Int {
        var lo = 0, hi = count
        while lo < hi {
            let mid = (lo + hi) / 2
            if self[mid].id < id { lo = mid + 1 } else { hi = mid }
        }
        return lo
    }

    func index(of id: Int) -> Int? {
        let i = slot(of: id)
        return i < count && self[i].id == id ? i : nil
    }

    /// 같은 id 는 바꾸고 없으면 순서에 맞게 넣는다. 새 id 가 마지막보다 크면(답이 흐를 때 대부분) 그냥 붙인다
    mutating func upsert(_ m: ChatMessage) {
        if let last, m.id > last.id { append(m); return }
        let i = slot(of: m.id)
        if i < count, self[i].id == m.id { self[i] = m } else { insert(m, at: i) }
    }
}

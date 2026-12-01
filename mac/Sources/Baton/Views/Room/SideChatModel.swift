import Foundation
import Observation

/// 사이드 채팅의 질문 하나와 그 답
struct SideTurn: Identifiable {
    enum Status: Equatable { case running, done, canceled, failed(String) }

    let id: Int
    let question: String
    var events: [ParsedEvent] = []
    /// 질문을 보낸 시각(ms). 진행 줄의 지난 시간
    let startedAt: Double
    var status: Status = .running
}

/// 방 하나의 사이드 채팅: 고른 글을 두고 방 대화를 갈라 이 맥에서만 읽기 전용으로 묻는다.
/// 코어가 첫 질문을 방 세션에서 가르고 이어 묻기를 잇는다. 서버·디스크에 남기지 않는다
@MainActor @Observable
final class SideChatModel {
    let roomId: Int
    /// 사이드 채팅마다 새로 만든다. 코어 알림은 이 값이 같을 때만 받는다
    let sideId = UUID().uuidString
    let quote: String
    private(set) var turns: [SideTurn] = []
    var draft = ""
    /// 질문 하나를 못 보낸 이유(입력칸 위에 보인다). 방 원본을 못 받았으면 [다시 시도]
    private(set) var notice: String?
    private(set) var canRetry = false
    /// 입력칸에 포커스를 줄 때 올라간다
    private(set) var focusSerial = 0
    private(set) var stopping = false

    @ObservationIgnored private unowned let app: AppModel
    /// 답 조각 key 가 방 채팅(서버 이벤트 id)과 겹치지 않게 큰 수부터 센다(펼침 상태를 같은 RoomModel 에 둔다)
    @ObservationIgnored private var eventSeq = 1_000_000_000
    @ObservationIgnored private var discarded = false
    /// 끝난 턴의 답 조각(턴 id → 묶은 결과). 질문을 칠 때·다른 턴 이벤트가 올 때마다 다시 묶지 않게 기억한다
    @ObservationIgnored private var partsCache: [Int: [ClaudePart]] = [:]

    init(roomId: Int, quote: String, app: AppModel) {
        self.roomId = roomId
        self.quote = quote
        self.app = app
    }

    var running: Bool { turns.last?.status == .running }

    func focus() { focusSerial += 1 }

    /// 턴의 답 조각. 끝난 턴(더 이벤트가 오지 않는다)은 한 번만 묶는다
    func parts(_ t: SideTurn) -> [ClaudePart] {
        if t.status == .running { return RoomModel.sideParts(t.events, running: true) }
        if let c = partsCache[t.id] { return c }
        let p = RoomModel.sideParts(t.events, running: false)
        partsCache[t.id] = p
        return p
    }

    /// 질문을 보낸다. 고른 글은 매번 같이 보내고, 코어가 방에서 새로 갈라질 때만 프롬프트에 붙인다
    func send() {
        let q = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, !running else { return }
        draft = ""
        notice = nil
        canRetry = false
        stopping = false
        turns.append(SideTurn(id: turns.count, question: q, startedAt: Date().timeIntervalSince1970 * 1000))
        Task {
            do {
                try await app.call("sideAsk", .object([
                    "roomId": .number(Double(roomId)), "sideId": .string(sideId), "text": .string(q), "quote": .string(quote),
                ]))
            } catch {
                giveBack(q, AppModel.message(error), retry: false)
            }
        }
    }

    func stop() {
        guard running, !stopping else { return }
        stopping = true
        Task { try? await app.call("sideStop", .object(["roomId": .number(Double(roomId)), "sideId": .string(sideId)]), toast: false) }
    }

    /// 방 원본을 못 받아 되돌린 질문을 다시 보낸다
    func retry() { send() }

    /// 새 사이드 채팅으로 바뀌거나 방을 떠나 버린다. 돌던 질문은 멈춘다
    func discard() {
        discarded = true
        if running { Task { try? await app.call("sideStop", .object(["roomId": .number(Double(roomId)), "sideId": .string(sideId)]), toast: false) } }
    }

    /// 캡처: 끝난 질문 하나와 도는 질문 하나(코어 없이)
    func capturePreset() {
        guard AppModel.capturing else { return }
        func ev(_ content: JSON) -> ParsedEvent? {
            eventSeq += 1
            return ParsedEvent(id: eventSeq, event: .object(["type": .string("assistant"), "message": .object(["model": .string("claude-opus-5-5"), "content": .array([content])])]), at: Date().timeIntervalSince1970 * 1000 - 12000)
        }
        let now = Date().timeIntervalSince1970 * 1000
        var a = SideTurn(id: 0, question: "이게 왜 false 가 돼?", startedAt: now - 60000)
        a.events = [ev(.object(["type": .string("text"), "text": .string("서버가 하트비트를 30초 넘게 못 받으면 그 요청을 **실패**로 처리하고 다음 실행을 배정합니다. 그 뒤 늦게 온 하트비트에는 `running: false` 로 답해서 코어가 실행을 멈추게 합니다.")]))].compactMap { $0 }
        a.status = .done
        var b = SideTurn(id: 1, question: "그럼 30초는 어디서 정해?", startedAt: now - 12000)
        b.events = [ev(.object(["type": .string("tool_use"), "id": .string("t1"), "name": .string("Grep"), "input": .object(["pattern": .string("30_000|30000")])]))].compactMap { $0 }
        partsCache = [:]
        turns = [a, b]
    }

    // MARK: 코어 알림

    func ingest(_ event: JSON) {
        guard !discarded, let i = turns.indices.last, turns[i].status == .running else { return }
        eventSeq += 1
        if let e = ParsedEvent(id: eventSeq, event: event, at: Date().timeIntervalSince1970 * 1000) { turns[i].events.append(e) }
    }

    func finish(ok: Bool, error: String?) {
        guard let i = turns.indices.last, turns[i].status == .running else { return }
        stopping = false
        if ok { turns[i].status = .done; return }
        switch error {
        case "CANCELED": turns[i].status = .canceled
        case "TRANSCRIPT_FAILED": giveBack(turns[i].question, Format.errorText("TRANSCRIPT_FAILED"), retry: true)
        default: turns[i].status = .failed(Format.errorText(error ?? ""))
        }
    }

    /// 보내지 못한 질문을 입력칸에 되돌리고 그 턴을 지운다
    private func giveBack(_ q: String, _ text: String, retry: Bool) {
        if let i = turns.indices.last, turns[i].question == q, turns[i].events.isEmpty { turns.remove(at: i) }
        draft = q
        notice = text
        canRetry = retry
        stopping = false
    }
}

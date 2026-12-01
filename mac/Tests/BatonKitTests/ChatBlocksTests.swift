import Foundation
import Testing
@testable import BatonKit

/// 서버 메시지 한 건(JSON 에서 해석)
private func msg(_ id: Int, _ kind: String, status: String = "", requestId: Int? = nil, userId: Int? = 1, body: String = "", answeredAt: Double? = nil) -> ChatMessage {
    var o: [String: Any] = ["id": id, "kind": kind, "status": status, "userId": userId as Any, "userName": "가", "body": body, "createdAt": Double(id) * 1000]
    if userId == nil { o["userId"] = nil }
    if let requestId { o["requestId"] = requestId }
    if let answeredAt { o["answeredAt"] = answeredAt }
    return ChatMessage(JSON(foundation: o))!
}

private func text(_ id: Int, rid: Int, _ s: String) -> ChatMessage {
    event(id, rid: rid, ["type": "text", "text": s])
}

private func tool(_ id: Int, rid: Int, _ name: String, _ input: [String: Any] = [:], useId: String? = nil, parent: String? = nil) -> ChatMessage {
    event(id, rid: rid, ["type": "tool_use", "id": useId ?? "t\(id)", "name": name, "input": input], parent: parent)
}

private func event(_ id: Int, rid: Int, _ content: [String: Any], parent: String? = nil) -> ChatMessage {
    var ev: [String: Any] = ["type": "assistant", "message": ["model": "claude-opus-5-5", "content": [content]]]
    if let parent { ev["parent_tool_use_id"] = parent }
    let body = String(data: try! JSONSerialization.data(withJSONObject: ev), encoding: .utf8)!
    return msg(id, "claude_event", requestId: rid, userId: nil, body: body)
}

@Suite struct ChatBlocksTests {
    @Test func upsertKeepsIdOrder() {
        var list = [msg(1, "chat"), msg(5, "chat")]
        list.upsert(msg(9, "chat")) // 끝에 붙임
        list.upsert(msg(3, "chat")) // 가운데 넣기
        list.upsert(msg(5, "chat", body: "고침")) // 같은 id 는 바꿈
        list.upsert(msg(0, "chat")) // 맨 앞
        #expect(list.map(\.id) == [0, 1, 3, 5, 9])
        #expect(list[3].body == "고침")
        #expect(list.index(of: 9) == 4)
        #expect(list.index(of: 4) == nil)
        #expect(list.slot(of: 4) == 3)
    }

    /// 끝난 요청의 블록·줄을 기억해 다시 묶어도, 매번 처음부터 묶은 것과 결과가 같다
    @Test func cachedBuildMatchesFresh() {
        let plan: [String: Any] = ["items": [["content": "하나", "status": "completed"], ["content": "둘", "status": "in_progress"]]]
        var steps: [[ChatMessage]] = []
        var m: [ChatMessage] = [msg(1, "chat", body: "안녕"), msg(2, "claude_request", status: "running", body: "해 줘")]
        steps.append(m)
        m += [text(3, rid: 2, "첫 글"), tool(4, rid: 2, "Read", ["file_path": "/a"]), tool(5, rid: 2, "Bash", ["command": "ls"]), tool(6, rid: 2, PlanList.toolName, plan)]
        steps.append(m)
        m[1] = msg(2, "claude_request", status: "done", body: "해 줘", answeredAt: 7000)
        steps.append(m)
        m += [msg(8, "chat", userId: 2, body: "다른 사람"), msg(9, "claude_request", status: "running", body: "또")]
        steps.append(m)
        m += [tool(10, rid: 9, "Task", ["description": "찾기"], useId: "ag"), tool(11, rid: 9, "Grep", ["pattern": "x"], parent: "ag"), text(12, rid: 9, "끝")]
        steps.append(m)
        m[m.index(of: 9)!] = msg(9, "claude_request", status: "done", body: "또", answeredAt: 13000)
        steps.append(m)
        // [다시 보내기]: 옛 이벤트를 지우고 다시 실행
        m.removeAll { $0.requestId == 2 && $0.kind == "claude_event" }
        m[m.index(of: 2)!] = msg(2, "claude_request", status: "running", body: "해 줘")
        steps.append(m)
        m.upsert(text(14, rid: 2, "다시 쓴 글"))
        steps.append(m)

        var cached = ChatBuilder()
        for (i, s) in steps.enumerated() {
            var fresh = ChatBuilder()
            let a = cached.build(s, now: { 1 })
            let b = fresh.build(s, now: { 1 })
            #expect(a.items == b.items, "단계 \(i)")
            #expect(a.rows == b.rows, "단계 \(i)")
            #expect(a.rowIndex == b.rowIndex, "단계 \(i)")
            #expect(a.background == b.background, "단계 \(i)")
            // 같은 메시지로 한 번 더 묶어도(캐시 적중) 같다
            let again = cached.build(s, now: { 1 })
            #expect(again.rows == b.rows, "단계 \(i) 다시")
        }
        // 끝난 요청의 할 일 목록은 그 요청의 마지막 블록에 붙는다
        let done = cached.build(steps[5], now: { 1 })
        #expect(done.rows.contains { if case .claudePlan(let items, let live) = $0.kind { items.count == 2 && !live } else { false } })
        // 서브에이전트가 한 일은 그 카드 안으로
        #expect(done.rows.contains { if case .claudePart(.agent(_, let title, _, let parts)) = $0.kind { title == "찾기" && parts.count == 1 } else { false } })
    }

    /// 다시 보낸 요청이 같은 상태(error)·같은 이벤트 수로 끝났고 그 사이 묶기가 안 돌았어도 옛 답이 보이지 않는다
    @Test func retryWithoutBuildDropsOldBlocks() {
        let old = [msg(2, "claude_request", status: "error", body: "해 줘"), text(3, rid: 2, "옛 답")]
        let new = [msg(2, "claude_request", status: "error", body: "해 줘"), text(4, rid: 2, "새 답")]
        var b = ChatBuilder()
        _ = b.build(old, now: { 1 })
        b.forgetRun(2)
        var fresh = ChatBuilder()
        #expect(b.build(new, now: { 1 }).rows == fresh.build(new, now: { 1 }).rows)
        // 방을 통째로 다시 읽을 때도: 기억을 비우면 처음부터 묶은 것과 같다
        var c = ChatBuilder()
        _ = c.build(old, now: { 1 })
        c.resetCache()
        #expect(c.build(new, now: { 1 }).rows == fresh.build(new, now: { 1 }).rows)
    }

    /// 사이드 답과 방 답은 같은 서브에이전트 묶기·생각 시간 규칙
    @Test func sidePartsMatchRoomRender() {
        let evs = [tool(1, rid: 9, "Task", ["description": "찾기"], useId: "ag"), tool(2, rid: 9, "Grep", ["pattern": "x"], parent: "ag"), text(3, rid: 9, "끝")]
        let side = ChatBuilder.sideParts(evs.compactMap(\.event), running: false)
        let req = msg(9, "claude_request", status: "done", answeredAt: 5000)
        let room = ChatBuilder.claudeBlocks(req, evs.compactMap(\.event), start: 0).flatMap { b -> [ClaudePart] in
            if case .claude(_, _, _, let parts, _, _) = b.item { parts } else { [] }
        }
        #expect(side == room)
        #expect(side.count == 2)
    }
}

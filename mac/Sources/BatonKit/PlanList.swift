import Foundation

/// 할 일 목록 한 항목(방 도구 mcp__rooms__plan 의 items 한 칸)
public struct PlanItem: Equatable, Sendable {
    public enum Status: String, Equatable, Sendable { case pending, inProgress = "in_progress", completed }
    public var content: String
    public var status: Status

    public init(content: String, status: Status) {
        self.content = content
        self.status = status
    }
}

/// Claude 가 mcp__rooms__plan 으로 보낸 할 일 목록을 읽는다. 입력은 매번 전체 목록이다
public enum PlanList {
    public static let toolName = "mcp__rooms__plan"

    /// 도구 입력 `{items:[{content,status}]}` → 목록. 내용이 빈 항목은 빼고, 모르는 상태는 남음으로 본다. 항목이 없으면 nil
    public static func parse(input: JSON?) -> [PlanItem]? {
        let items = (input?["items"]?.array ?? []).compactMap { j -> PlanItem? in
            guard let c = j["content"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty else { return nil }
            return PlanItem(content: c, status: j["status"]?.string.flatMap(PlanItem.Status.init(rawValue:)) ?? .pending)
        }
        return items.isEmpty ? nil : items
    }

    /// 한 답의 도구 호출 중 마지막으로 읽히는 plan 호출의 목록
    public static func latest(_ calls: [(name: String, input: JSON)]) -> [PlanItem]? {
        calls.reversed().lazy.filter { $0.name == toolName }.compactMap { parse(input: $0.input) }.first
    }

    public static func doneCount(_ items: [PlanItem]) -> Int { items.filter { $0.status == .completed }.count }

    /// 펼친 카드 머리("할 일 · 2/4")
    public static func progress(_ items: [PlanItem]) -> String { "할 일 · \(doneCount(items))/\(items.count)" }

    /// 접은 한 줄("할 일 4/4")
    public static func collapsedTitle(_ items: [PlanItem]) -> String { "할 일 \(doneCount(items))/\(items.count)" }
}

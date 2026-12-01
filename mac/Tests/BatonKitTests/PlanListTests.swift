import Testing
@testable import BatonKit

@Suite struct PlanListTests {
    private func item(_ c: String, _ s: String) -> JSON { .object(["content": .string(c), "status": .string(s)]) }

    @Test func parsesItemsAndProgressText() {
        let input = JSON.object(["items": .array([item("조사", "completed"), item("구현", "in_progress"), item("테스트", "pending"), item("정리", "pending")])])
        let list = PlanList.parse(input: input)
        #expect(list?.map(\.status) == [.completed, .inProgress, .pending, .pending])
        #expect(list?.first?.content == "조사")
        #expect(PlanList.progress(list!) == "할 일 · 1/4")
        #expect(PlanList.collapsedTitle(list!) == "할 일 1/4")
    }

    @Test func skipsEmptyContentAndTreatsUnknownStatusAsPending() {
        let input = JSON.object(["items": .array([item(" ", "completed"), item(" 읽기 ", "weird"), .string("x")])])
        #expect(PlanList.parse(input: input) == [PlanItem(content: "읽기", status: .pending)])
    }

    @Test func noItemsIsNil() {
        #expect(PlanList.parse(input: nil) == nil)
        #expect(PlanList.parse(input: .object([:])) == nil)
        #expect(PlanList.parse(input: .object(["items": .array([])])) == nil)
    }

    @Test func latestPicksLastPlanCall() {
        let a = JSON.object(["items": .array([item("a", "pending")])])
        let b = JSON.object(["items": .array([item("b", "completed")])])
        let bad = JSON.object(["items": .array([])])
        let calls: [(name: String, input: JSON)] = [(PlanList.toolName, a), ("Bash", .object([:])), (PlanList.toolName, b), (PlanList.toolName, bad)]
        #expect(PlanList.latest(calls)?.first?.content == "b")
        #expect(PlanList.latest([("Bash", a)]) == nil)
    }

    @Test func planToolIsHiddenFromToolLines() {
        #expect(ToolText.isHidden(PlanList.toolName))
    }
}

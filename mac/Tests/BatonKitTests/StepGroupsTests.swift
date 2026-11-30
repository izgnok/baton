import Testing
@testable import BatonKit

struct StepGroupsTests {
    @Test func groupsRunsOfTwoOrMore() {
        // 글 · 도구 · 도구 · 글 · 도구 · 생각 · 도구
        let c = StepGroups.chunks([false, true, true, false, true, true, true])
        #expect(c == [.single(0), .steps(1..<3), .single(3), .steps(4..<7)])
    }

    @Test func singleStepStaysAlone() {
        #expect(StepGroups.chunks([true, false, true]) == [.single(0), .single(1), .single(2)])
        #expect(StepGroups.chunks([]) == [])
        #expect(StepGroups.doneTitle(3) == "작업 3개")
    }
}

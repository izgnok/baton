import Testing
@testable import BatonKit

@Suite struct QuestionFormTests {
    private let input = JSON.object(["questions": .array([
        .object(["question": .string("담당자는 어떻게 반영할까요?"), "header": .string("담당자"), "multiSelect": .bool(false), "options": .array([
            .object(["label": .string("조회 때 거름 (Recommended)"), "description": .string("요청마다 거른다")]),
            .object(["label": .string("사본에 칸 추가"), "description": .string("")]),
        ])]),
        .object(["question": .string("어느 화면?"), "header": .string("화면"), "multiSelect": .bool(true), "options": .array([
            .object(["label": .string("목록")]), .object(["label": .string("상세")]),
        ])]),
        .object(["question": .string(""), "options": .array([])]),
    ])])

    @Test func parsesQuestionsAndRecommended() {
        let qs = QuestionForm.parse(input)
        #expect(qs.count == 2)
        #expect(qs[0].options[0].name == "조회 때 거름" && qs[0].options[0].recommended)
        #expect(!qs[0].options[1].recommended)
        #expect(qs[1].multiSelect)
    }

    @Test func toggleSingleReplacesAndClearsOther() {
        var c = QuestionForm.toggleOther(AskChoice(), multi: false)
        c.other = "직접"
        c = QuestionForm.toggle(c, label: "A", multi: false)
        #expect(c.picked == ["A"] && !c.otherOn)
        c = QuestionForm.toggle(c, label: "B", multi: false)
        #expect(c.picked == ["B"])
    }

    @Test func toggleMultiAddsAndRemoves() {
        var c = QuestionForm.toggle(AskChoice(), label: "목록", multi: true)
        c = QuestionForm.toggle(c, label: "상세", multi: true)
        c = QuestionForm.toggle(c, label: "목록", multi: true)
        #expect(c.picked == ["상세"])
    }

    @Test func answersNeedEveryQuestion() {
        let qs = QuestionForm.parse(input)
        let one = AskChoice(picked: ["조회 때 거름 (Recommended)"])
        #expect(QuestionForm.answers(qs, [one, AskChoice()]) == nil)
        let two = AskChoice(picked: ["목록"], other: " 둘 다 ", otherOn: true)
        #expect(QuestionForm.answers(qs, [one, two]) == ["담당자는 어떻게 반영할까요?": "조회 때 거름 (Recommended)", "어느 화면?": "목록, 둘 다"])
        #expect(QuestionForm.answer(AskChoice(other: "  ", otherOn: true)) == nil)
    }
}

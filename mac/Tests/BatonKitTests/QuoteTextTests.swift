import Testing
@testable import BatonKit

@Suite struct QuoteTextTests {
    @Test func selectionTrimsAndRejectsBlank() {
        #expect(QuoteText.selection("  \n ") == nil)
        #expect(QuoteText.selection("  원인은 x \n") == "원인은 x")
    }

    @Test func blockQuotesEveryLine() {
        #expect(QuoteText.block("a") == "> a")
        #expect(QuoteText.block("a\n\nb") == "> a\n>\n> b")
    }

    @Test func insertIntoEmptyAndFilledComposer() {
        let r = QuoteText.insert("a", into: "")
        #expect(r.text == "> a\n\n" && r.caret == 5)
        #expect(QuoteText.insert("a", into: "질문\n\n").text == "질문\n\n> a\n\n")
        let m = QuoteText.insert("a\nb", into: "x")
        #expect(m.text == "x\n\n> a\n> b\n\n" && m.caret == m.text.utf16.count)
    }

    @Test func previewKeepsThreeLines() {
        #expect(QuoteText.preview("1\n2\n3") == "1\n2\n3")
        #expect(QuoteText.preview("1\n2\n3\n4") == "1\n2\n3…")
    }
}

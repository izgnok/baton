import Testing
@testable import BatonKit

@Suite struct VisualLineTests {
    @Test func matchWholeLineOnly() {
        #expect(VisualLine.match("@outputs/chart.html")?.path == "outputs/chart.html")
        #expect(VisualLine.match("@outputs/chart.html")?.kind == .html)
        #expect(VisualLine.match("  @outputs/a/b.PNG ")?.path == "outputs/a/b.PNG")
        #expect(VisualLine.match("  @outputs/a/b.PNG ")?.kind == .image)
        #expect(VisualLine.match("@outputs/x.svg")?.kind == .html)
        #expect(VisualLine.match("여기 @outputs/chart.html 봐") == nil)
        #expect(VisualLine.match("@outputs/data.csv") == nil)
        #expect(VisualLine.match("@inputs/a.png") == nil)
        #expect(VisualLine.match("@shared/outputs/c.html")?.path == "outputs/c.html")
        #expect(VisualLine.match("@shared/outputs/c.html")?.kind == .html)
    }
}

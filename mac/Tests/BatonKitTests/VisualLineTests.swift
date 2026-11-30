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

    @Test func writtenFileBecomesCard() {
        #expect(VisualLine.written("/Users/a/.baton/9/shared/outputs/kanban.html")! == ("outputs/kanban.html", .html))
        #expect(VisualLine.written("/Users/a/.baton/9/shared/outputs/차트/a.PNG")! == ("outputs/차트/a.PNG", .image))
        #expect(VisualLine.written("/Users/a/.baton/9/shared/outputs/정리.md") == nil)
        #expect(VisualLine.written("/Users/a/.baton/9/shared/inputs/a.png") == nil)
        #expect(VisualLine.written("/Users/a/repos/x/outputs/a.html") == nil)
    }
}

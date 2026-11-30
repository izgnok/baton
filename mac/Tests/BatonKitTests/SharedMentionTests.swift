import Foundation
import Testing
@testable import BatonKit

@Suite struct SharedMentionTests {
    private func paths(_ text: String) -> [String] { SharedMention.tokens(in: text).map(\.path) }

    @Test func findsInputsOutputsMemory() {
        #expect(paths("봐줘\n@inputs/a.png\n@inputs/b-2.pdf") == ["inputs/a.png", "inputs/b-2.pdf"])
        #expect(paths("@outputs/정리.md 에 남겼어요") == ["outputs/정리.md"])
        #expect(paths("@memory/INDEX.md") == ["memory/INDEX.md"])
        #expect(paths("@shared/outputs/report.html 도") == ["outputs/report.html"]) // 자동완성이 넣는 형태
    }

    @Test func tokenRangeCoversTheMention() {
        let text = "앞 @inputs/a.png 뒤"
        let t = SharedMention.tokens(in: text)
        #expect(t.count == 1)
        #expect(String(text[t[0].range]) == "@inputs/a.png")
    }

    @Test func trimsTrailingPunctuationAndSkipsNonMentions() {
        #expect(paths("(@inputs/a.png), 확인해 주세요.") == ["inputs/a.png"])
        #expect(paths("`@inputs/a.png`") == ["inputs/a.png"])
        #expect(paths("@inputs/a.png.") == ["inputs/a.png"])
        #expect(paths("mail@inputs/a.png").isEmpty) // 단어 중간
        #expect(paths("@inputs/").isEmpty) // 이름 없음
        #expect(paths("@inputs/.").isEmpty)
        #expect(paths("@claude @members/x @repo/inputs/a").isEmpty)
        #expect(paths("@inputs/a.png@inputs/b.png") == ["inputs/a.png@inputs/b.png"]) // 공백이 없으면 한 덩어리
    }

    @Test func urlRoundTrip() throws {
        let path = "inputs/매출 표 (1).png"
        let url = try #require(SharedMention.url(for: path))
        #expect(url.scheme == "baton-shared")
        #expect(SharedMention.path(from: url) == path)
        #expect(SharedMention.path(from: URL(string: "https://example.com/inputs/a")!) == nil)
    }

    @Test func linkedAddsLinksExceptInCode() throws {
        let md = try AttributedString(markdown: "보세요 @inputs/a.png 그리고 `@outputs/x.md` 도", options: .init(interpretedSyntax: .inlineOnly))
        let out = SharedMention.linked(md)
        let links = out.runs.compactMap { r in r.link.map { (String(out[r.range].characters), $0) } }
        #expect(links.count == 1)
        #expect(links[0].0 == "@inputs/a.png")
        #expect(SharedMention.path(from: links[0].1) == "inputs/a.png")
        #expect(String(out.characters) == String(md.characters)) // 글은 그대로
    }
}

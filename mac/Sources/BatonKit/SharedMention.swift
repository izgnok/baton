import Foundation

/// 채팅 글 안의 공유 파일 언급(`@inputs/…`·`@outputs/…`·`@memory/…`, 자동완성이 넣는 `@shared/…` 형태도). 눌러서 미리보기를 연다
public enum SharedMention {
    public struct Token: Equatable, Sendable {
        public let range: Range<String.Index>
        /// 공유 폴더 기준 경로(`inputs/a.png`)
        public let path: String
    }

    private static let dirs = ["inputs/", "outputs/", "memory/"]
    private static let trailing: Set<Character> = [".", ",", ";", ":", "!", "?", ")", "]", "}", ">", "\"", "'", "`", "”", "’", "。", "，"]
    static let scheme = "baton-shared"

    /// 글 안의 언급을 앞에서부터 모두 찾는다. 글자·숫자·`/` 바로 뒤의 `@`(이메일·경로 중간)는 건너뛴다.
    /// 경로는 공백 앞까지이고 끝의 문장부호는 뗀다(그래서 이름에 공백이 있는 파일은 -로 바꿔 올린다)
    public static func tokens(in text: String) -> [Token] {
        var out: [Token] = []
        var i = text.startIndex
        while let at = text[i...].firstIndex(of: "@") {
            i = text.index(after: at)
            if at > text.startIndex {
                let prev = text[text.index(before: at)]
                if prev.isLetter || prev.isNumber || prev == "_" || prev == "/" { continue }
            }
            var rest = text[i...]
            if rest.hasPrefix("shared/") { rest = rest.dropFirst("shared/".count) }
            guard let dir = dirs.first(where: { rest.hasPrefix($0) }) else { continue }
            var end = rest.firstIndex(where: \.isWhitespace) ?? text.endIndex
            while end > rest.startIndex, trailing.contains(text[text.index(before: end)]) { end = text.index(before: end) }
            guard text.distance(from: rest.startIndex, to: end) > dir.count else { continue }
            out.append(Token(range: at..<end, path: String(text[rest.startIndex..<end])))
            i = end
        }
        return out
    }

    /// 눌렀을 때 앱이 알아보는 주소(`baton-shared:///inputs/a.png`)
    public static func url(for path: String) -> URL? {
        var c = URLComponents()
        c.scheme = scheme
        c.path = "/" + path
        return c.url
    }

    /// `url(for:)` 로 만든 주소에서 공유 폴더 기준 경로를 되돌린다. 다른 주소면 nil
    public static func path(from url: URL) -> String? {
        guard url.scheme == scheme, url.path.count > 1 else { return nil }
        return String(url.path.dropFirst())
    }

    /// 글 안의 언급에 링크를 단다. 코드 서식(`…`) 안은 건너뛴다
    public static func linked(_ source: AttributedString) -> AttributedString {
        let plain = String(source.characters)
        var out = source
        for t in tokens(in: plain) {
            let from = out.characters.index(out.startIndex, offsetBy: plain.distance(from: plain.startIndex, to: t.range.lowerBound))
            let to = out.characters.index(out.startIndex, offsetBy: plain.distance(from: plain.startIndex, to: t.range.upperBound))
            if out[from..<to].runs.contains(where: { $0.inlinePresentationIntent?.contains(.code) == true }) { continue }
            out[from..<to].link = url(for: t.path)
        }
        return out
    }
}

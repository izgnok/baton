import Foundation

/// 답 글 인용 규칙: 고른 글 다듬기, `>` 인용 만들기, 입력창에 넣기, 사이드 채팅 머리 미리보기
public enum QuoteText {
    /// 앞뒤 공백·줄바꿈을 자른 고른 글. 비면 nil(메뉴를 띄우지 않는다)
    public static func selection(_ raw: String) -> String? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return s.isEmpty ? nil : s
    }

    /// 줄마다 `> `, 빈 줄은 `>` (코어 sidePrompt 와 같은 규칙)
    public static func block(_ s: String) -> String {
        s.split(separator: "\n", omittingEmptySubsequences: false).map { $0.isEmpty ? ">" : "> \($0)" }.joined(separator: "\n")
    }

    /// 입력창 글 끝에 인용을 붙인다. 앞 글이 있으면 끝 빈 줄을 정리하고 빈 줄 하나를 둔다. 인용 뒤 빈 줄 하나, 캐럿은 끝(UTF-16)
    public static func insert(_ quote: String, into text: String) -> (text: String, caret: Int) {
        var head = text
        while let last = head.last, last.isWhitespace { head.removeLast() }
        let out = (head.isEmpty ? "" : head + "\n\n") + block(quote) + "\n\n"
        return (out, out.utf16.count)
    }

    /// 세 줄까지, 넘치면 셋째 줄 끝에 …
    public static func preview(_ s: String) -> String {
        let lines = s.split(separator: "\n", omittingEmptySubsequences: false)
        guard lines.count > 3 else { return s }
        return lines.prefix(3).joined(separator: "\n") + "…"
    }
}

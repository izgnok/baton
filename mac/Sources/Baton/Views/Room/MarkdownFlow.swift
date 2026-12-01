import SwiftUI
import AppKit

extension MarkdownStyle {
    /// `apply` 와 같은 규칙(Inline)을 AppKit 속성으로(고를 수 있는 문단용 NSTextView). 링크 색은 NSTextView 의 linkTextAttributes 가 칠한다
    static func ns(_ source: AttributedString, size: CGFloat, weight: Fonts.Weight, color: Color, sizeOverride: CGFloat? = nil, lineSpacing: CGFloat) -> NSAttributedString {
        let base = sizeOverride ?? size
        let para = NSMutableParagraphStyle()
        para.lineSpacing = lineSpacing
        let out = NSMutableAttributedString()
        for run in source.runs {
            let look = Inline(run.inlinePresentationIntent, weight: weight)
            var font: NSFont = look.code ? .monospacedSystemFont(ofSize: base - 1, weight: .regular) : nsFont(base, look.weight)
            var attrs: [NSAttributedString.Key: Any] = [.paragraphStyle: para, .foregroundColor: NSColor(color)]
            if look.code { attrs[.backgroundColor] = NSColor(Theme.card) }
            if look.italic { font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask) }
            attrs[.font] = font
            if look.strike { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link { attrs[.link] = link }
            out.append(NSAttributedString(string: String(source[run.range].characters), attributes: attrs))
        }
        return out
    }

    static func nsFont(_ size: CGFloat, _ weight: Fonts.Weight) -> NSFont {
        if Fonts.ready, let f = NSFont(name: weight.psName, size: size) { return f }
        let w: NSFont.Weight = switch weight { case .regular: .regular; case .medium: .medium; case .semibold: .semibold; case .bold: .bold }
        return .systemFont(ofSize: size, weight: w)
    }
}

/// 방 답 마크다운을 "이어진 글 묶음"과 "따로 그리는 블록"으로 나눈다. 글 묶음은 텍스트 뷰 하나라 여러 문단에 걸쳐 고를 수 있다
enum MarkdownFlow {
    enum Segment {
        /// 문단·목록 항목·인용문·제목이 이어진 것. first: 답의 첫 블록인지(제목 위 여백)
        case flow([MarkdownBlock], first: Bool)
        /// 코드 블록·표·구분선·시각화 줄
        case block(MarkdownBlock, first: Bool)
    }

    static func segments(_ blocks: [MarkdownBlock]) -> [Segment] {
        var out: [Segment] = []
        var run: [MarkdownBlock] = []
        var runFirst = true
        for (i, b) in blocks.enumerated() {
            if isFlow(b) {
                if run.isEmpty { runFirst = i == 0 }
                run.append(b)
            } else {
                if !run.isEmpty { out.append(.flow(run, first: runFirst)); run = [] }
                out.append(.block(b, first: i == 0))
            }
        }
        if !run.isEmpty { out.append(.flow(run, first: runFirst)) }
        return out
    }

    private static func isFlow(_ b: MarkdownBlock) -> Bool {
        switch b {
        case .heading, .listItem, .quote: true
        case .paragraph(let t): VisualLine.match(String(t.characters)) == nil
        default: false
        }
    }
}

extension NSAttributedString.Key {
    /// 인용문 왼쪽 세로줄을 그릴 범위
    static let quoteBar = NSAttributedString.Key("batonQuoteBar")
}

extension MarkdownStyle {
    /// 이어진 글 블록을 문단 하나씩(블록 사이 8, 제목 위 +8)으로 이어 붙인다. 블록 안 줄바꿈은 같은 문단으로(U+2028)
    static func flow(_ blocks: [MarkdownBlock]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (i, b) in blocks.enumerated() {
            let last = i == blocks.count - 1
            let para = NSMutableParagraphStyle()
            let piece: NSMutableAttributedString
            switch b {
            case .heading(let level, let text):
                piece = NSMutableAttributedString(attributedString: ns(SharedMention.linked(text), size: 15, weight: level <= 2 ? .bold : .semibold, color: Theme.text, sizeOverride: level == 1 ? 17 : 15, lineSpacing: 4))
                para.lineSpacing = 4
                if i > 0 { para.paragraphSpacingBefore = 8 }
            case .listItem(let ordered, let index, let depth, let text):
                let lead = CGFloat(depth) * 24
                para.lineSpacing = 5
                para.firstLineHeadIndent = lead
                para.headIndent = lead + 28
                para.tabStops = [NSTextTab(textAlignment: .right, location: lead + 24), NSTextTab(textAlignment: .left, location: lead + 28)]
                piece = NSMutableAttributedString(string: "\t\(ordered ? "\(index)." : (depth == 0 ? "•" : "◦"))\t",
                                                  attributes: [.font: nsFont(15, .regular), .foregroundColor: NSColor(Theme.sub)])
                piece.append(ns(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.text, lineSpacing: 5))
            case .quote(let text):
                piece = NSMutableAttributedString(attributedString: ns(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.sub, lineSpacing: 5))
                para.lineSpacing = 5
                para.firstLineHeadIndent = 15
                para.headIndent = 15
                piece.addAttribute(.quoteBar, value: true, range: NSRange(location: 0, length: piece.length))
            case .paragraph(let text):
                piece = NSMutableAttributedString(attributedString: ns(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.text, lineSpacing: 5))
                para.lineSpacing = 5
            default:
                continue
            }
            piece.mutableString.replaceOccurrences(of: "\n", with: "\u{2028}", options: [], range: NSRange(location: 0, length: piece.length))
            if !last {
                para.paragraphSpacing = 8
                piece.append(NSAttributedString(string: "\n", attributes: piece.length > 0 ? piece.attributes(at: piece.length - 1, effectiveRange: nil) : [:]))
            }
            piece.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: piece.length))
            out.append(piece)
        }
        return out
    }
}

import SwiftUI

/// 마크다운 블록을 SwiftUI 로 그린다. 제목 크기는 점검표 2.1(h1 17 · h2 15 · h3 15)
struct MarkdownView: View {
    let blocks: [MarkdownBlock]
    /// 미리보기 창처럼 방 모델이 없으면 @outputs 한 줄도 글로 그린다
    @Environment(RoomModel.self) private var room: RoomModel?
    @Environment(\.textPickable) private var pickable
    @Environment(\.selKey) private var selKey

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if room != nil, pickable {
                // 방 답: 이어진 글 블록(문단·목록·인용문·제목)을 텍스트 뷰 하나로 — 여러 문단에 걸쳐 고를 수 있다.
                // 코드 블록·표·구분선·시각화 줄에서만 끊긴다
                ForEach(Array(MarkdownFlow.segments(blocks).enumerated()), id: \.offset) { i, seg in
                    Group {
                        switch seg {
                        case .flow(let flow, let first):
                            SelectableText(text: MarkdownStyle.flow(flow)).padding(.top, !first && flow.first.map(isHeading) == true ? 8 : 0)
                        case .block(let block, let first):
                            blockView(block, pick: true).padding(.top, !first && isHeading(block) ? 8 : 0)
                        }
                    }
                    .environment(\.selKey, selKey?.appending(i))
                }
            } else {
                ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                    blockView(block, pick: false).padding(.top, i > 0 && isHeading(block) ? 8 : 0)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    private func isHeading(_ b: MarkdownBlock) -> Bool { if case .heading = b { true } else { false } }

    @ViewBuilder
    /// pick: 방 답(채팅 고르기) — 코드 블록·표 칸도 고를 수 있는 조각으로
    private func blockView(_ block: MarkdownBlock, pick: Bool) -> some View {
        switch block {
        case .heading(let level, let text):
            Text(MarkdownStyle.apply(SharedMention.linked(text), size: 15, weight: level <= 2 ? .bold : .semibold, color: Theme.text, sizeOverride: level == 1 ? 17 : 15))
                .lineSpacing(4)
        case .paragraph(let text):
            if let room, let v = VisualLine.match(String(text.characters)) {
                VisualCard(room: room, path: v.path, kind: v.kind)
            } else {
                Text(MarkdownStyle.apply(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.text)).lineSpacing(5)
            }
        case .listItem(let ordered, let index, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(ordered ? "\(index)." : (depth == 0 ? "•" : "◦"))
                    .font(Fonts.font(15, .regular)).foregroundStyle(Theme.sub)
                    .frame(width: 24, alignment: .trailing)
                Text(MarkdownStyle.apply(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.text)).lineSpacing(5)
            }
            .padding(.leading, CGFloat(depth) * 24)
        case .quote(let text):
            HStack(alignment: .top, spacing: 12) {
                Rectangle().fill(Theme.line).frame(width: 3)
                Text(MarkdownStyle.apply(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.sub)).lineSpacing(5)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .code(_, let text):
            CodeBlockView(text: text, pickable: pick)
        case .table(let header, let rows):
            tableView(header: header, rows: rows, pickable: pick)
        case .rule:
            Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4)
        }
    }

    /// pickable: 칸마다 채팅 고르기 조각(경로 = 줄 번호(머리 0), 칸 번호)
    private func tableView(header: [AttributedString], rows: [[AttributedString]], pickable: Bool) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow { ForEach(Array(header.enumerated()), id: \.offset) { j, c in cell(c, bold: true, pickable: pickable).environment(\.selKey, selKey?.appending(0).appending(j)) } }
                ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                    GridRow { ForEach(Array(row.enumerated()), id: \.offset) { j, c in cell(c, bold: false, pickable: pickable).environment(\.selKey, selKey?.appending(i + 1).appending(j)) } }
                }
            }
            .overlay(Rectangle().strokeBorder(Theme.line, lineWidth: 1))
        }
    }

    @ViewBuilder
    private func cellText(_ text: AttributedString, bold: Bool, pickable: Bool) -> some View {
        if pickable {
            SelectableText(text: MarkdownStyle.ns(SharedMention.linked(text), size: 13, weight: bold ? .semibold : .regular, color: Theme.text, lineSpacing: 0), wraps: false)
        } else {
            Text(MarkdownStyle.apply(SharedMention.linked(text), size: 13, weight: bold ? .semibold : .regular, color: Theme.text))
        }
    }

    private func cell(_ text: AttributedString, bold: Bool, pickable: Bool) -> some View {
        cellText(text, bold: bold, pickable: pickable)
            .padding(.horizontal, 12).padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(Rectangle().strokeBorder(Theme.line, lineWidth: 0.5))
    }
}

/// 코드 블록: 12/18 고정폭, 줄바꿈 없이 가로 스크롤
struct CodeBlockView: View {
    let text: String
    /// 채팅 고르기 조각으로 그린다(방 답)
    var pickable = false

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Group {
                if pickable {
                    SelectableText(text: Self.attributed(text), wraps: false)
                } else {
                    Text(text.isEmpty ? " " : text)
                        .font(.system(size: 12, design: .monospaced))
                        .lineSpacing(18 - 14.3) // 12px 고정폭의 글자 높이(약 14.3) 위에 줄 높이 18
                        .foregroundStyle(Theme.text)
                        .fixedSize(horizontal: true, vertical: true)
                        .textSelection(.enabled)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
    }
}

extension CodeBlockView {
    static func attributed(_ text: String) -> NSAttributedString {
        let para = NSMutableParagraphStyle()
        para.lineSpacing = 18 - 14.3
        return NSAttributedString(string: text.isEmpty ? " " : text, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .regular), .foregroundColor: NSColor(Theme.text), .paragraphStyle: para,
        ])
    }
}

/// 인라인 서식(굵게·기울임·코드·취소선·링크)을 Pretendard 글꼴·색으로 바꾼다
enum MarkdownStyle {
    static func apply(_ source: AttributedString, size: CGFloat, weight: Fonts.Weight, color: Color, sizeOverride: CGFloat? = nil) -> AttributedString {
        var out = source
        let base = sizeOverride ?? size
        for run in source.runs {
            let intent = run.inlinePresentationIntent ?? []
            var font: Font
            if intent.contains(.code) {
                font = .system(size: base - 1, design: .monospaced)
                out[run.range].backgroundColor = Theme.card
            } else {
                let strong = intent.contains(.stronglyEmphasized)
                font = Fonts.font(base, strong && weight == .regular ? .bold : weight)
            }
            if intent.contains(.emphasized) { font = font.italic() }
            out[run.range].font = font
            out[run.range].foregroundColor = color
            if intent.contains(.strikethrough) { out[run.range].strikethroughStyle = .single }
            if run.link != nil {
                out[run.range].foregroundColor = Theme.accentText
                out[run.range].underlineStyle = .single
            }
        }
        return out
    }
}

import SwiftUI

/// 마크다운 블록을 SwiftUI 로 그린다. 제목 크기는 점검표 2.1(h1 17 · h2 15 · h3 15)
struct MarkdownView: View {
    let blocks: [MarkdownBlock]
    /// 미리보기 창처럼 방 모델이 없으면 @outputs 한 줄도 글로 그린다
    @Environment(RoomModel.self) private var room: RoomModel?
    @Environment(\.textPickable) private var pickable
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let room, pickable {
                // 방 답: 이어진 글 블록(문단·목록·인용문·제목)을 텍스트 뷰 하나로 — 여러 문단에 걸쳐 고를 수 있다.
                // 코드 블록·표·구분선·시각화 줄에서만 끊긴다
                ForEach(Array(MarkdownFlow.segments(blocks).enumerated()), id: \.offset) { _, seg in
                    switch seg {
                    case .flow(let flow, let first):
                        pickText(room, MarkdownStyle.flow(flow)).padding(.top, !first && flow.first.map(isHeading) == true ? 8 : 0)
                    case .block(let block, let first): blockView(block).padding(.top, !first && isHeading(block) ? 8 : 0)
                    }
                }
            } else {
                ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                    blockView(block).padding(.top, i > 0 && isHeading(block) ? 8 : 0)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    private func isHeading(_ b: MarkdownBlock) -> Bool { if case .heading = b { true } else { false } }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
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
            CodeBlockView(text: text)
        case .table(let header, let rows):
            tableView(header: header, rows: rows)
        case .rule:
            Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4)
        }
    }

    /// [인용] = 입력창 끝에 `>` 인용, [사이드 채팅에서 질문] = 오른쪽 칸 사이드 채팅
    private func pickText(_ room: RoomModel, _ text: NSAttributedString) -> some View {
        SelectableText(text: text, onOpen: { openURL($0) }) { kind, picked in
            switch kind {
            case .quote: room.composer.quote(picked)
            case .side: room.openSideChat(quote: picked)
            }
        }
    }

    private func tableView(header: [AttributedString], rows: [[AttributedString]]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow { ForEach(Array(header.enumerated()), id: \.offset) { _, c in cell(c, bold: true) } }
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    GridRow { ForEach(Array(row.enumerated()), id: \.offset) { _, c in cell(c, bold: false) } }
                }
            }
            .overlay(Rectangle().strokeBorder(Theme.line, lineWidth: 1))
        }
    }

    private func cell(_ text: AttributedString, bold: Bool) -> some View {
        Text(MarkdownStyle.apply(SharedMention.linked(text), size: 13, weight: bold ? .semibold : .regular, color: Theme.text))
            .padding(.horizontal, 12).padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(Rectangle().strokeBorder(Theme.line, lineWidth: 0.5))
    }
}

/// 코드 블록: 12/18 고정폭, 줄바꿈 없이 가로 스크롤
struct CodeBlockView: View {
    let text: String

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(text.isEmpty ? " " : text)
                .font(.system(size: 12, design: .monospaced))
                .lineSpacing(18 - 14.3) // 12px 고정폭의 글자 높이(약 14.3) 위에 줄 높이 18
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: true, vertical: true)
                .textSelection(.enabled)
                .padding(.horizontal, 16).padding(.vertical, 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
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

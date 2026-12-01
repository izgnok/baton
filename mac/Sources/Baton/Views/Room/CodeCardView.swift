import SwiftUI

struct CodeCardView: View {
    let model: RoomModel
    let card: CodeResult

    private var head: String {
        "커밋 전 변경 · \(card.name) · 파일 \(card.files.count)개" + (card.ahead > 0 ? " · 올리지 않은 커밋 \(card.ahead)개" : "")
    }

    var body: some View {
        let open = model.openDiffs.contains(card.id)
        VStack(alignment: .leading, spacing: 8) {
            Text(head).typo(.uiStrong).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail).help(head)
            if !card.files.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(card.files.enumerated()), id: \.offset) { _, f in fileRow(f) }
                }
            }
            if !card.diff.isEmpty {
                Button(open ? "diff 접기" : "diff 보기") {
                    model.openDiffs.toggle(card.id)
                }
                .buttonStyle(TextButtonStyle(color: Theme.accentText))
                .padding(.leading, -6)
                if open {
                    DiffView(diff: card.diff)
                    if card.truncated { Text("앞부분만 보여요").typo(.caption).foregroundStyle(Theme.sub) }
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .boxed()
        .id("card:\(card.id)")
    }

    private func fileRow(_ f: CodeResult.File) -> some View {
        let (glyph, color, tip): (String, Color, String) = switch f.status {
        case "M": ("M", Theme.accentText, "수정")
        case "??", "A": (f.status == "??" ? "?" : "A", Theme.successText, "새 파일")
        case "D": ("D", Theme.dangerText, "삭제")
        default: (f.status, Theme.sub, f.status)
        }
        return HStack(spacing: 8) {
            Text(glyph).foregroundStyle(color).frame(width: 24, alignment: .leading).help(tip)
            Text(ToolText.shortPath(f.path)).lineLimit(1).truncationMode(.middle).foregroundStyle(Theme.text).help(f.path)
        }
        .font(.system(size: 12, design: .monospaced))
    }
}

/// diff: 12/18 고정폭, 줄마다 색, 가로·세로 스크롤(최대 높이 320)
struct DiffView: View {
    let diff: String
    /// 줄 나누기와 가장 긴 줄은 만들 때 한 번만(body 마다 자르지 않는다)
    private let lines: [String]
    private let longest: String

    init(diff: String) {
        self.diff = diff
        var l = diff.components(separatedBy: "\n")
        if l.last == "" { l.removeLast() }
        lines = l
        longest = l.max { $0.count < $1.count } ?? ""
    }

    private func fill(_ l: String) -> Color {
        if l.hasPrefix("+++") || l.hasPrefix("---") || l.hasPrefix("diff ") || l.hasPrefix("index ") || l.hasPrefix("@@") { return .clear }
        if l.hasPrefix("+") { return Theme.diffAdd }
        if l.hasPrefix("-") { return Theme.diffDel }
        return .clear
    }

    private func color(_ l: String) -> Color {
        l.hasPrefix("+++") || l.hasPrefix("---") || l.hasPrefix("diff ") || l.hasPrefix("index ") || l.hasPrefix("@@") ? Theme.sub : Theme.text
    }

    var body: some View {
        ScrollView([.horizontal, .vertical]) {
            ZStack(alignment: .topLeading) {
                Color.clear.frame(height: 0).containerRelativeFrame(.horizontal) // 가로는 스크롤 영역 폭 이상으로
                // LazyVStack 폭은 지금 만들어진 줄 중 가장 긴 줄로 정해진다 → 가장 긴 줄 폭을 미리 잡아 스크롤 중 폭이 늘지 않게
                Text(longest).font(.system(size: 12, design: .monospaced)).lineLimit(1).fixedSize()
                    .padding(.horizontal, 12).frame(height: 0).hidden()
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, l in
                        Text(l.isEmpty ? " " : l)
                            .font(.system(size: 12, design: .monospaced)).foregroundStyle(color(l))
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 12)
                            .frame(maxWidth: .infinity, minHeight: 18, alignment: .leading)
                            .background(fill(l))
                    }
                }
                .padding(.vertical, 8)
            }
        }
        .frame(maxHeight: 320)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bg))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
    }
}

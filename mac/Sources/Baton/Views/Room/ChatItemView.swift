import SwiftUI

// MARK: 색·크기

/// 내용 폭에 맞추되 limit 를 넘지 않는다(frame(maxWidth:) 는 남는 폭을 다 차지해서 쓸 수 없다)
struct MaxWidth: Layout {
    var limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews[0].sizeThatFits(ProposedViewSize(width: min(proposal.width ?? limit, limit), height: proposal.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

private struct ChatWidthKey: EnvironmentKey { static let defaultValue: CGFloat = 760 }

extension EnvironmentValues {
    /// 채팅 영역 폭(말풍선 78%·Claude 블록 88% 상한 계산용)
    var chatWidth: CGFloat {
        get { self[ChatWidthKey.self] }
        set { self[ChatWidthKey.self] = newValue }
    }
}

// MARK: 항목

struct ChatItemView: View {
    let row: ChatRow
    let model: RoomModel
    @Environment(\.chatWidth) private var chatWidth

    var body: some View {
        content
            .environment(\.selKey, SelKey(row: row.id)) // 채팅 고르기: 이 줄의 조각들
            // 공유 파일 링크는 미리보기 창으로, 그 밖의 링크는 기본대로 연다
            .environment(\.openURL, OpenURLAction { url in
                guard let path = SharedMention.path(from: url) else { return .systemAction }
                model.openPreview(path)
                return .handled
            })
    }

    @ViewBuilder private var content: some View {
        switch row.kind {
        case .item(let item): itemView(item)
        case .claudeHead(let modelName):
            claudeLine(top: 0) {
                HStack(spacing: 6) {
                    Text("CLAUDE").font(Fonts.font(12, .semibold)).tracking(0.7).foregroundStyle(Theme.primary)
                    if let label = modelName.map(Format.modelLabel), !label.isEmpty {
                        Text("· \(label)").typo(.caption).foregroundStyle(Theme.sub)
                    }
                }
            }
        case .claudePart(let part): claudeLine { ClaudePartView(model: model, part: part) }
        case .claudeSteps(let parts, let live): claudeLine { StepGroupView(model: model, key: row.id, parts: parts, live: live) }
        case .claudePlan(let items, let live): claudeLine { PlanCardView(model: model, key: row.id, items: items, live: live) }
        case .claudeProgress(let line): claudeLine { ProgressLineView(line: line) }
        case .claudeCard(let card):
            CodeCardView(model: model, card: card)
                .padding(.top, row.gap)
                .frame(maxWidth: chatWidth * 0.88, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Claude 답 한 줄: 왼쪽 세로줄은 위 간격까지 덮어 이어져 보이게 한다
    private func claudeLine<C: View>(top: CGFloat? = nil, @ViewBuilder _ c: () -> C) -> some View {
        c()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, top ?? row.gap)
            .padding(.leading, 14)
            .overlay(alignment: .leading) { Rectangle().fill(Theme.primary).frame(width: 2) }
            .padding(.top, top == nil ? 0 : row.gap)
            .frame(maxWidth: chatWidth * 0.88, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func itemView(_ item: ChatItem) -> some View {
        switch item {
        case .human(let m, let continuing):
            HumanMessageView(model: model, m: m, continuing: continuing, meta: nil)
        case .request(let m, let continuing, let meta):
            HumanMessageView(model: model, m: m, continuing: continuing, meta: meta)
        case .claude: EmptyView() // 줄로 펴서 그린다(ChatRow.rows)
        case .notice(let m):
            Text(m.body).typo(.caption).foregroundStyle(Theme.sub)
                .lineLimit(1).truncationMode(.tail).help(m.body)
                .frame(maxWidth: .infinity, alignment: .center)
        }
    }
}

extension View {
    /// 카드 바탕 + 선 테두리 상자(남의 말·진행 표시·서브에이전트·도구 줄·diff 카드)
    func boxed() -> some View {
        background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.line, lineWidth: 1))
    }
}

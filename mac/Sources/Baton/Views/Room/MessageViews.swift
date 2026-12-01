import SwiftUI
import AppKit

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
        case .claudeSteps(let parts, let live): claudeLine { StepGroupView(model: model, parts: parts, live: live) }
        case .claudePlan(let items, let live): claudeLine { PlanCardView(items: items, live: live) }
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

/// 사람 메시지. 내 것은 오른쪽 진녹 상자, 남의 것은 왼쪽 카드 상자 + 위에 사람별 이름 색. 같은 사람 연속이면 이름·아바타 생략(CH2)
struct HumanMessageView: View {
    let model: RoomModel
    let m: ChatMessage
    let continuing: Bool
    /// 이 말풍선 아래에 상태 줄을 붙일 요청(한 답에 묶인 질문들 중 마지막 말풍선에만, 상태는 부모 요청 것). nil 이면 안 붙인다
    let meta: ChatMessage?
    @Environment(\.chatWidth) private var chatWidth

    private var mine: Bool { m.userId == model.me }
    private var idx: Int { Format.personIndex(m.userId ?? 0) }
    private var avatarFill: Color { mine ? Theme.mine : Theme.personText[idx] }
    private var avatarText: Color { mine ? Theme.onMine : Theme.onPerson }

    var body: some View {
        if mine { mineBody } else { otherBody }
    }

    private var time: some View { Text(Format.formatTime(m.createdAt)).typo(.caption).foregroundStyle(Theme.sub) }

    private var bubbleLimit: CGFloat { max(240, chatWidth * 0.78 - 90) }

    /// 채팅 고르기 조각(줄을 넘어 이어 고른다). 내 상자는 진녹 바탕이라 글·링크 색을 바탕에 맞춘다
    private var bubbleText: some View {
        SelectableText(text: MarkdownStyle.ns(SharedMention.linked(AttributedString(m.body)), size: 15, weight: .regular, color: mine ? Theme.onMine : Theme.text, lineSpacing: 5),
                       hug: true, linkColor: mine ? Theme.onMine : Theme.accentText)
            .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var avatar: some View {
        Text(Format.initial(m.userName))
            .font(Fonts.font(14, .bold)).foregroundStyle(avatarText)
            .frame(width: 32, height: 32).background(Circle().fill(avatarFill))
            .accessibilityHidden(true)
    }

    private var mineBody: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack(alignment: .bottom, spacing: 8) {
                time
                MaxWidth(limit: bubbleLimit) {
                    bubbleText.background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.mine))
                }
                if continuing { Color.clear.frame(width: 32, height: 1) } else { avatar }
            }
            if let meta { RequestMeta(model: model, m: meta, mine: meta.userId == model.me).padding(.trailing, 40) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    /// 남의 말도 오른쪽(왼쪽은 Claude 만). 이름·사람별 색·카드 상자로 내 말과 구분한다
    private var otherBody: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .trailing, spacing: 4) {
                    if !continuing {
                        Text(m.userName ?? "알 수 없음").typo(.uiStrong).foregroundStyle(Theme.personText[idx]).lineLimit(1)
                    }
                    HStack(alignment: .bottom, spacing: 8) {
                        time
                        MaxWidth(limit: bubbleLimit) { bubbleText.boxed() }
                    }
                }
                if continuing { Color.clear.frame(width: 32, height: 1) } else { avatar }
            }
            if let meta { RequestMeta(model: model, m: meta, mine: meta.userId == model.me).padding(.trailing, 40) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

extension View {
    /// 카드 바탕 + 선 테두리 상자(남의 말·진행 표시·서브에이전트·도구 줄·diff 카드)
    func boxed() -> some View {
        background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.line, lineWidth: 1))
    }
}

/// 요청 상태 줄: 상태 칩 · 실패 사유 · [지금 보내기] · [중단] · [다시 보내기] · 승인 대기
struct RequestMeta: View {
    let model: RoomModel
    let m: ChatMessage
    let mine: Bool

    var body: some View {
        // 첫 답은 끝났고 백그라운드 작업만 도는 중: 칩·[중단] 없이 끝난 요청처럼 둔다(작업별 중단은 백그라운드 칸에서)
        let answered = m.status == "running" && m.answeredAt != nil
        HStack(spacing: 8) {
            if !answered { StatusBadge(status: m.status) }
            if (m.status == "failed" || m.status == "held"), let err = m.error {
                let text = Format.failText(err)
                Text(text).typo(.ui).foregroundStyle(Theme.dangerText).lineLimit(1).truncationMode(.tail).help(text)
            }
            if m.status == "queued", mine, !m.body.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/"), model.hasRunningRequest {
                Button("지금 보내기") { model.inject(m.id) }.buttonStyle(.baton(.soft, .small)).help("실행 중인 Claude 가 다음 단계에서 읽고 같은 답에 반영해요")
            }
            if ["queued", "running", "held"].contains(m.status), !answered, mine || model.isOwner {
                Button("중단") { model.cancel(m.id) }.buttonStyle(.baton(.danger, .small)).help(m.status == "queued" ? "대기 취소" : "")
            }
            if ["failed", "held", "cancelled"].contains(m.status), mine {
                Button("다시 보내기") { model.retry(m.id) }.buttonStyle(.baton(.soft, .small))
            }
            if m.status == "running", let ap = model.approvals[m.id] {
                let text = ap.toolName == QuestionForm.toolName ? "\(ap.userName) 님 답 기다리는 중 · Claude 질문" : "\(ap.userName) 님 승인 기다리는 중 · \(ToolText.label(ap.toolName))"
                Text(text).typo(.uiStrong).foregroundStyle(Theme.warnText).lineLimit(1).truncationMode(.tail).help(text)
            }
        }
    }
}

struct StatusBadge: View {
    let status: String

    private var colors: (bg: Color, fg: Color) {
        switch status {
        case "running": (Theme.accentSoft, Theme.accentText)
        case "done": (Theme.successText.opacity(0.14), Theme.successText)
        case "failed": (Theme.dangerText.opacity(0.14), Theme.dangerText)
        case "held": (Theme.warnText.opacity(0.16), Theme.warnText)
        default: (Theme.card, Theme.sub)
        }
    }

    var body: some View {
        Text(Format.statusText[status] ?? status)
            .typo(.captionStrong).foregroundStyle(colors.fg)
            .padding(.horizontal, 8).frame(height: 20)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(colors.bg))
    }
}

// MARK: Claude 답

/// Claude 답 안의 조각 하나(서브에이전트 카드 안에서도 같은 걸 쓴다)
struct ClaudePartView: View {
    let model: RoomModel
    let part: ClaudePart

    var body: some View {
        switch part {
        case .text(let key, let blocks): MarkdownView(blocks: blocks, cacheKey: key)
        case .tool(let key, let useId, let name, let input):
            if name == QuestionForm.toolName { QuestionCardView(model: model, useId: useId, input: input) }
            else if !ToolText.isHidden(name) { ToolLineView(model: model, key: key, name: name, input: input) }
        case .thinking(let key, let text, let seconds): ThinkingLineView(model: model, key: key, text: text, seconds: seconds)
        case .agent(let key, let title, let running, let parts): AgentCardView(model: model, key: key, title: title, running: running, parts: parts)
        case .error(let text): Text(text).typo(.ui).foregroundStyle(Theme.dangerText)
        case .visual(_, let path, let kind): VisualCard(room: model, path: path, kind: kind)
        case .notice(let key, let text, let warn):
            HStack(spacing: 6) {
                // 백그라운드 작업 끝남(bg:)은 시계, 레포 공지는 가지, 경고는 삼각형
                Image(systemName: warn ? "exclamationmark.triangle" : key.hasPrefix("bg:") ? "clock.arrow.circlepath" : "arrow.triangle.branch").font(.system(size: 12, weight: .semibold))
                Text(text).lineLimit(2).truncationMode(.middle).help(text)
            }
            .typo(.caption).foregroundStyle(warn ? Theme.warnText : Theme.sub)
        }
    }
}

/// 접기 화살표: 펼침 ⌄(chevron.down), 접힘 ›(chevron.right) — 묶음·할 일·서브에이전트·도구·생각 줄이 같은 규칙
struct DisclosureChevron: View {
    let open: Bool

    var body: some View {
        Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
    }
}

/// 묶음·서브에이전트 안 조각 목록(뷰 수백 개가 한 줄에 몰리지 않게). 실행 중에는 마지막 3개만 그리고 앞쪽은 "이전 n개 보기"로,
/// 끝난 것은 앞 20개만 그리고 나머지는 "n개 더 보기"로 접는다
struct PartListView: View {
    let model: RoomModel
    let parts: [ClaudePart]
    let live: Bool
    @Environment(\.selKey) private var selKey
    @Local private var showAll = false

    private static let liveTail = 3
    private static let doneHead = 20

    var body: some View {
        let visible = parts.filter { if case .tool(_, _, let name, _) = $0 { !ToolText.isHidden(name) } else { true } }
        let cut = live && !showAll && visible.count > Self.liveTail ? visible.count - Self.liveTail : 0
        let rest = !live && !showAll && visible.count > Self.doneHead ? visible.count - Self.doneHead : 0
        VStack(alignment: .leading, spacing: 8) {
            if cut > 0 {
                Button("이전 \(cut)개 보기") { showAll = true }.buttonStyle(.text)
            }
            // 고르기 key 는 전체 목록에서의 순번(접어도 같은 조각은 같은 key)
            ForEach(Array(visible.enumerated().dropFirst(cut).dropLast(rest)), id: \.element.id) { i, part in
                ClaudePartView(model: model, part: part).environment(\.selKey, selKey?.appending(i))
            }
            if rest > 0 {
                Button("\(rest)개 더 보기") { showAll = true }.buttonStyle(.text)
            }
        }
    }
}

/// 접히는 작업 묶음: 진행 중이면 점 + 지금 단계 + 작업 수(펼침), 끝났으면 "작업 n개"(접힘)
struct StepGroupView: View {
    let model: RoomModel
    let parts: [ClaudePart]
    let live: Bool
    /// nil 이면 진행 중일 때만 펼친다. 누르면 그 뒤로는 사용자가 고른 대로
    @Local private var open: Bool?

    var body: some View {
        let isOpen = open ?? live
        VStack(alignment: .leading, spacing: 6) {
            Button { open = !isOpen } label: {
                HStack(spacing: 6) {
                    if live { WorkingDots() }
                    Text(live ? "\(Self.current(parts)) · \(parts.count)개" : StepGroups.doneTitle(parts.count))
                        .lineLimit(1).truncationMode(.tail)
                    DisclosureChevron(open: isOpen)
                }
                .typo(.caption).foregroundStyle(Theme.sub)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(isOpen ? "펼침" : "접힘")
            if isOpen {
                PartListView(model: model, parts: parts, live: live)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 2) }
            }
        }
    }

    /// 마지막 도구 줄의 이름(예: "명령 실행"), 없으면 "생각하는 중"
    private static func current(_ parts: [ClaudePart]) -> String {
        for p in parts.reversed() { if case .tool(_, _, let name, let input) = p { return "\(ToolText.summary(name: name, input: input).label) 중" } }
        return "생각하는 중"
    }
}

/// 할 일 목록 카드. 진행 중인 답은 펼쳐 두고, 끝난 답은 "할 일 4/4 ›" 한 줄로 접는다
struct PlanCardView: View {
    let items: [PlanItem]
    let live: Bool
    /// nil 이면 진행 중일 때만 펼친다. 누르면 그 뒤로는 사용자가 고른 대로
    @Local private var open: Bool?

    var body: some View {
        let isOpen = open ?? live
        VStack(alignment: .leading, spacing: 6) {
            Button { open = !isOpen } label: {
                HStack(spacing: 4) {
                    Text(isOpen ? PlanList.progress(items) : PlanList.collapsedTitle(items))
                    DisclosureChevron(open: isOpen)
                    if isOpen { Spacer(minLength: 0) }
                }
                .typo(.caption).foregroundStyle(Theme.sub)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(isOpen ? "펼침" : "접힘")
            if isOpen {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: Self.icon(item.status)).font(.system(size: 11)).foregroundStyle(Theme.sub)
                        Text(item.content).typo(.ui).foregroundStyle(item.status == .inProgress ? Theme.text : Theme.sub)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .frame(maxWidth: isOpen ? .infinity : nil, alignment: .leading)
        .padding(.horizontal, isOpen ? 10 : 0).padding(.vertical, isOpen ? 8 : 0)
        .modifier(OptionalBox(on: isOpen))
    }

    private static func icon(_ s: PlanItem.Status) -> String {
        switch s {
        case .completed: "checkmark.circle"
        case .inProgress: "ellipsis.circle"
        case .pending: "circle.dashed"
        }
    }
}

private struct OptionalBox: ViewModifier {
    let on: Bool
    func body(content: Content) -> some View { if on { content.boxed() } else { content } }
}

/// 움직이는 점 세 개(작업 중 표시)
struct WorkingDots: View {
    var body: some View { PulseDots(size: 4, spacing: 2) }
}

/// 지금 단계 한 줄 + 요청 시각부터 지난 시간(1초마다 갱신). 길이가 넘치면 값만 말줄임
struct ProgressLineView: View {
    let line: ProgressLine

    var body: some View {
        let tip = line.detail.isEmpty ? line.label : "\(line.label) · \(line.detail)"
        // 지난 시간은 ElapsedLabel 이 스스로 1초마다 바꾼다(SwiftUI 타이머는 창 전체 배치를 다시 돌린다)
        HStack(spacing: 6) {
            Text(line.detail.isEmpty ? line.label : "\(line.label) ·").fixedSize()
            if !line.detail.isEmpty { Text(line.detail).lineLimit(1).truncationMode(.tail) }
            HStack(spacing: 0) {
                if !(line.detail.isEmpty && line.label.hasSuffix("…")) { Text("· ") }
                ElapsedLabel(since: line.since, size: Typo.ui.size)
            }
            .fixedSize()
        }
        .typo(.ui).foregroundStyle(Theme.sub)
        .padding(.horizontal, 12).padding(.vertical, 8)
        .boxed()
        .help(tip)
    }
}

/// 생각 블록 한 줄. 내용이 있으면 눌러서 펼친다
struct ThinkingLineView: View {
    let model: RoomModel
    let key: String
    let text: String
    let seconds: Int?

    var body: some View {
        let title = "생각함" + (seconds.map { " · \(RunProgress.elapsedText($0))" } ?? "")
        let open = model.openTools.contains(key)
        VStack(alignment: .leading, spacing: 4) {
            if text.isEmpty {
                Text(title).padding(.horizontal, 12)
            } else {
                Button {
                    model.openTools.toggle(key)
                } label: {
                    HStack(spacing: 6) {
                        DisclosureChevron(open: open).frame(width: 10)
                        Text(title)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "펼침" : "접힘")
                if open {
                    Text(text).lineSpacing(3).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                }
            }
        }
        .typo(.ui).foregroundStyle(Theme.sub)
    }
}

/// 서브에이전트 카드. 작업 중이면 펼침, 끝났으면 접힘이 기본이고 머리를 누르면 뒤집힌다
struct AgentCardView: View {
    let model: RoomModel
    let key: String
    let title: String
    let running: Bool
    let parts: [ClaudePart]

    var body: some View {
        let open = running != model.toggledAgents.contains(key)
        let head = title.isEmpty ? "서브에이전트" : "서브에이전트 · \(title)"
        VStack(alignment: .leading, spacing: 8) {
            Button {
                model.toggledAgents.toggle(key)
            } label: {
                HStack(spacing: 6) {
                    DisclosureChevron(open: open).frame(width: 10)
                    Text(head).lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 8)
                    Text(running ? "작업 중" : "끝남").typo(.caption).foregroundStyle(running ? Theme.accentText : Theme.sub).fixedSize()
                }
                .typo(.ui).foregroundStyle(Theme.sub)
                .padding(.horizontal, 12).padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "펼침" : "접힘")
            .boxed()
            .help(head)
            if open && !parts.isEmpty {
                PartListView(model: model, parts: parts, live: running)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 2) }
                .padding(.leading, 12)
            }
        }
    }
}

/// 도구 호출 한 줄(누르면 입력 전체). 긴 값은 한 줄 말줄임 + 툴팁(CH5·CH6)
struct ToolLineView: View {
    let model: RoomModel
    let key: String
    let name: String
    let input: JSON

    var body: some View {
        let s = ToolText.summary(name: name, input: input)
        let open = model.openTools.contains(key)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                model.openTools.toggle(key)
            } label: {
                HStack(spacing: 6) {
                    DisclosureChevron(open: open).frame(width: 10)
                    Text(s.detail.isEmpty ? s.label : "\(s.label) ·").fixedSize()
                    if !s.detail.isEmpty {
                        Text(s.detail).lineLimit(1).truncationMode(name == "Bash" ? .tail : .middle)
                    }
                    Spacer(minLength: 0)
                }
                .typo(.ui).foregroundStyle(Theme.sub)
                .padding(.horizontal, 12).padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "펼침" : "접힘")
            .help(s.detail.isEmpty ? s.label : "\(s.label) · \(s.detail)")
            // 누르면 펼치는 버튼이라 끌어서 고를 수 없다 → 오른쪽 클릭으로 경로·명령을 복사한다
            .contextMenu {
                if let body = ToolText.body(name: name, input: input) {
                    Button("보낸 글 복사") { copy(body) }
                } else {
                    Button(s.detail.isEmpty ? "복사" : "\(s.label) 내용 복사") { copy(s.detail.isEmpty ? s.label : s.detail) }
                }
                Button("입력 전체 복사") { copy(Self.pretty(input)) }
            }
            if open, let body = ToolText.body(name: name, input: input) {
                // 에이전트에 보낸 글은 JSON 대신 글 그대로
                Text(body).typo(.ui).foregroundStyle(Theme.text).lineSpacing(4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(.horizontal, 12).padding(.bottom, 12)
            } else if open {
                ScrollView { PrettyInputText(input: input) }
                    .frame(maxHeight: 240)
            }
        }
        .boxed()
    }

    private func copy(_ s: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(s, forType: .string)
    }

    static func pretty(_ j: JSON) -> String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? enc.encode(j)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }
}

/// 펼친 도구 줄의 입력 전체(JSON). 줄 머리가 다시 그려져도 입력이 같으면 다시 찍지 않게 따로 둔다
private struct PrettyInputText: View, Equatable {
    let input: JSON

    var body: some View {
        Text(ToolLineView.pretty(input))
            .font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.sub)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .padding(.horizontal, 12).padding(.bottom, 12)
    }
}

// MARK: 바뀐 코드 카드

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

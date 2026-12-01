import SwiftUI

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
    /// 펼침 기억 key(묶음 줄 id·서브에이전트 key)
    let key: String
    let parts: [ClaudePart]
    let live: Bool
    @Environment(\.selKey) private var selKey

    private static let liveTail = 3
    private static let doneHead = 20

    var body: some View {
        let showAll = model.shownAllParts.contains(key)
        let visible = parts.filter { if case .tool(_, _, let name, _) = $0 { !ToolText.isHidden(name) } else { true } }
        let cut = live && !showAll && visible.count > Self.liveTail ? visible.count - Self.liveTail : 0
        let rest = !live && !showAll && visible.count > Self.doneHead ? visible.count - Self.doneHead : 0
        VStack(alignment: .leading, spacing: 8) {
            if cut > 0 {
                Button("이전 \(cut)개 보기") { model.shownAllParts.set(key, true) }.buttonStyle(.text)
            }
            // 고르기 key 는 전체 목록에서의 순번(접어도 같은 조각은 같은 key)
            ForEach(Array(visible.enumerated().dropFirst(cut).dropLast(rest)), id: \.element.id) { i, part in
                ClaudePartView(model: model, part: part).environment(\.selKey, selKey?.appending(i))
            }
            if rest > 0 {
                Button("\(rest)개 더 보기") { model.shownAllParts.set(key, true) }.buttonStyle(.text)
            }
        }
    }
}

/// 접히는 작업 묶음: 진행 중이면 점 + 지금 단계 + 작업 수(펼침), 끝났으면 "작업 n개"(접힘)
struct StepGroupView: View {
    let model: RoomModel
    /// 줄 id(펼침 기억 key)
    let key: String
    let parts: [ClaudePart]
    let live: Bool

    var body: some View {
        // 안 눌렀으면(nil) 진행 중일 때만 펼친다. 누르면 그 뒤로는 사용자가 고른 대로
        let isOpen = model.openGroups.chosen(key) ?? live
        VStack(alignment: .leading, spacing: 6) {
            Button { model.openGroups.set(key, !isOpen) } label: {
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
                PartListView(model: model, key: key, parts: parts, live: live)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 2) }
            }
        }
    }

    /// 마지막 도구 줄의 이름(예: "명령 실행"), 없으면 "생각하는 중"
    private static func current(_ parts: [ClaudePart]) -> String {
        for p in parts.reversed() { if case .tool(_, _, let name, let input) = p { return "\(ToolText.summary(name: name, input: input).label) 중" } }
        return "생각하는 중…"
    }
}

/// 할 일 목록 카드. 진행 중인 답은 펼쳐 두고, 끝난 답은 "할 일 4/4 ›" 한 줄로 접는다
struct PlanCardView: View {
    let model: RoomModel
    /// 줄 id(펼침 기억 key)
    let key: String
    let items: [PlanItem]
    let live: Bool

    var body: some View {
        // 안 눌렀으면(nil) 진행 중일 때만 펼친다. 누르면 그 뒤로는 사용자가 고른 대로
        let isOpen = model.openGroups.chosen(key) ?? live
        VStack(alignment: .leading, spacing: 6) {
            Button { model.openGroups.set(key, !isOpen) } label: {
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
                        Image(systemName: Self.icon(item.status)).font(.system(size: 12)).foregroundStyle(Theme.sub)
                        Text(item.content).typo(.ui).foregroundStyle(item.status == .inProgress ? Theme.text : Theme.sub)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .frame(maxWidth: isOpen ? .infinity : nil, alignment: .leading)
        .padding(.horizontal, isOpen ? 12 : 0).padding(.vertical, isOpen ? 8 : 0)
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
                    Text(running ? "실행 중" : "완료").typo(.caption).foregroundStyle(running ? Theme.accentText : Theme.sub).fixedSize()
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
                PartListView(model: model, key: key, parts: parts, live: running)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 2) }
                .padding(.leading, 12)
            }
        }
    }
}

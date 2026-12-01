import SwiftUI

/// 오른쪽 칸 "사이드 채팅": 고른 글, 질문과 답, 입력칸(제목·닫기 ✕ 는 탭 줄에 있다)
struct SideChatPanel: View {
    let model: RoomModel
    let side: SideChatModel
    @FocusState private var inputFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        quoteView
                        ForEach(side.turns) { SideTurnView(model: model, side: side, turn: $0) }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(12)
                }
                .onChange(of: side.turns.count) { proxy.scrollTo("end", anchor: .bottom) }
                .onChange(of: side.turns.last?.events.count) { proxy.scrollTo("end", anchor: .bottom) }
            }
            Rectangle().fill(Theme.line).frame(height: 1)
            SideInput(side: side, inputFocused: $inputFocused)
        }
        .environment(model)
        .environment(\.chatWidth, 300)
        .environment(\.textPickable, false)
        .onChange(of: side.focusSerial, initial: true) { inputFocused = true }
    }

    private var quoteView: some View {
        HStack(alignment: .top, spacing: 10) {
            Rectangle().fill(Theme.line).frame(width: 3)
            Text(QuoteText.preview(side.quote)).typo(.ui).foregroundStyle(Theme.sub)
                .frame(maxWidth: .infinity, alignment: .leading).help(side.quote)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// 질문 하나와 그 답. 입력칸(`SideInput`)과 따로 둬서 질문을 칠 때 턴들이 다시 계산되지 않는다
private struct SideTurnView: View {
    let model: RoomModel
    let side: SideChatModel
    let turn: SideTurn

    var body: some View {
        let t = turn
        VStack(alignment: .leading, spacing: 8) {
            Text(t.question).typo(.body).foregroundStyle(Theme.onMine).textSelection(.enabled)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.mine))
                .frame(maxWidth: .infinity, alignment: .trailing)
            ForEach(side.parts(t), id: \.id) { ClaudePartView(model: model, part: $0) }
            switch t.status {
            case .running:
                HStack(spacing: 8) {
                    let step = RunProgress.step(t.events.flatMap(\.run))
                    ProgressLineView(line: ProgressLine(label: step.label, detail: step.detail, since: t.events.first?.at ?? t.startedAt))
                    Button(side.stopping ? "멈추는 중…" : "중단") { side.stop() }.buttonStyle(.text).disabled(side.stopping)
                }
            case .canceled: Text("중단됨").typo(.caption).foregroundStyle(Theme.sub)
            case .failed(let msg): Text(msg).typo(.ui).foregroundStyle(Theme.dangerText)
            case .done: EmptyView()
            }
        }
    }

}

/// 질문 입력칸. 글자마다 바뀌는 `draft` 는 여기서만 읽는다
private struct SideInput: View {
    let side: SideChatModel
    var inputFocused: FocusState<Bool>.Binding

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let n = side.notice {
                HStack(spacing: 8) {
                    Text(n).typo(.caption).foregroundStyle(Theme.dangerText)
                    if side.canRetry { Button("다시 시도") { side.retry() }.buttonStyle(TextButtonStyle(color: Theme.accentText)) }
                }
            }
            HStack(alignment: .bottom, spacing: 6) {
                TextField("질문 입력", text: Bindable(side).draft, axis: .vertical)
                    .textFieldStyle(.plain).typo(.ui).lineLimit(1...6)
                    .focused(inputFocused)
                    .onSubmit { side.send() }
                    .disabled(side.running)
                Button("보내기") { side.send() }
                    .buttonStyle(.baton(.primary, .small))
                    .disabled(side.running || side.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(inputFocused.wrappedValue ? Theme.accent : Theme.line, lineWidth: inputFocused.wrappedValue ? 2 : 1))
        }
        .padding(12)
    }
}

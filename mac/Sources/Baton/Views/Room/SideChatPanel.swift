import SwiftUI

/// 오른쪽 칸 "사이드 채팅": 머리(제목 · ✕), 고른 글, 질문과 답, 입력칸
struct SideChatPanel: View {
    let model: RoomModel
    let side: SideChatModel
    @FocusState private var inputFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: 1)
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

    private var header: some View {
        HStack {
            Text("사이드 채팅").typo(.uiStrong).foregroundStyle(Theme.text)
            Spacer()
            Button { model.closeSidePanel() } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.sub)
                    .frame(width: 24, height: 24).contentShape(Rectangle())
            }
            .buttonStyle(.plain).help("닫기").accessibilityLabel("사이드 채팅 닫기")
        }
        .padding(.horizontal, 12).frame(height: 40)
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
                .padding(.horizontal, 12).padding(.vertical, 8)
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
            case .canceled: Text("중단함").typo(.caption).foregroundStyle(Theme.sub)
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
                    if side.canRetry { Button("다시 시도") { side.retry() }.buttonStyle(.text) }
                }
            }
            HStack(alignment: .bottom, spacing: 6) {
                TextField("질문 입력", text: Bindable(side).draft, axis: .vertical)
                    .textFieldStyle(.plain).typo(.ui).lineLimit(1...6)
                    .focused(inputFocused)
                    .onSubmit { side.send() }
                    .disabled(side.running)
                Button { side.send() } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 18)).foregroundStyle(Theme.primary)
                }
                .buttonStyle(.plain).disabled(side.running || side.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .help("보내기").accessibilityLabel("보내기")
            }
            .padding(8)
            .boxed()
        }
        .padding(12)
    }
}

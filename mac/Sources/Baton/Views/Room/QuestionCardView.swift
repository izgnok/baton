import SwiftUI

/// Claude 선택 창(AskUserQuestion)을 채팅 안 카드로 그린다.
/// 이 맥에서 도는 실행이 답을 기다리면(요청한 사람) 고르고 [제출]·[건너뛰기], 아니면 질문만 보여 준다
struct QuestionCardView: View {
    let model: RoomModel
    let useId: String
    let input: JSON
    @Local private var choices: [AskChoice] = []

    private var questions: [AskQuestion] { QuestionForm.parse(input) }
    /// 답을 기다리는 질문(이 맥에서 도는 실행일 때만 있다)
    private var pending: ApprovalRequest? { model.app.questions.first { $0.toolUseId == useId && $0.roomId == model.roomId } }

    var body: some View {
        let qs = questions
        let live = pending
        VStack(alignment: .leading, spacing: 14) {
            if live != nil {
                HStack(spacing: 6) {
                    Circle().fill(Theme.warnText).frame(width: 7, height: 7)
                    Text("입력이 필요해요").typo(.captionStrong).foregroundStyle(Theme.warnText)
                }
            } else {
                Text("Claude 질문").typo(.captionStrong).foregroundStyle(Theme.sub)
            }
            ForEach(Array(qs.enumerated()), id: \.offset) { i, q in
                questionView(q, index: i, enabled: live != nil)
            }
            if let live {
                HStack(spacing: 8) {
                    Spacer()
                    Button("건너뛰기") { model.app.answerQuestion(live, answers: nil) }
                        .buttonStyle(.baton(.secondary, .small))
                    Button("제출") { if let a = QuestionForm.answers(qs, choices) { model.app.answerQuestion(live, answers: a) } }
                        .buttonStyle(.baton(.primary, .small))
                        .keyboardShortcut(.return, modifiers: .command)
                        .disabled(QuestionForm.answers(qs, choices) == nil)
                        .help("⌘↩")
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .boxed()
        .onAppear { if choices.count != qs.count { choices = Array(repeating: AskChoice(), count: qs.count) } }
        .onChange(of: qs.count) { if choices.count != qs.count { choices = Array(repeating: AskChoice(), count: qs.count) } }
    }

    private func choice(_ i: Int) -> AskChoice { i < choices.count ? choices[i] : AskChoice() }

    private func set(_ i: Int, _ c: AskChoice) {
        if choices.count <= i { choices += Array(repeating: AskChoice(), count: i + 1 - choices.count) }
        choices[i] = c
    }

    @ViewBuilder
    private func questionView(_ q: AskQuestion, index i: Int, enabled: Bool) -> some View {
        let c = choice(i)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if !q.header.isEmpty {
                    Text(q.header).typo(.captionStrong).foregroundStyle(Theme.sub)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
                }
                if q.multiSelect { Text("여러 개 고를 수 있어요").typo(.caption).foregroundStyle(Theme.sub) }
            }
            Text(q.question).typo(.body).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(q.options.enumerated()), id: \.offset) { _, o in
                    row(on: c.picked.contains(o.label), multi: q.multiSelect, enabled: enabled) {
                        set(i, QuestionForm.toggle(c, label: o.label, multi: q.multiSelect))
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(o.name).typo(.uiStrong).foregroundStyle(Theme.text)
                                if o.recommended {
                                    Text("추천").typo(.caption).foregroundStyle(Theme.accentText)
                                        .padding(.horizontal, 5).padding(.vertical, 1)
                                        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.accentSoft))
                                }
                            }
                            if !o.description.isEmpty {
                                Text(o.description).typo(.caption).foregroundStyle(Theme.sub).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                if enabled {
                    row(on: c.otherOn, multi: q.multiSelect, enabled: true) {
                        set(i, QuestionForm.toggleOther(c, multi: q.multiSelect))
                    } label: {
                        Text("기타").typo(.uiStrong).foregroundStyle(Theme.text)
                    }
                    if c.otherOn {
                        TextField("직접 입력", text: Binding(get: { choice(i).other }, set: { var n = choice(i); n.other = $0; set(i, n) }), axis: .vertical)
                            .textFieldStyle(.plain).typo(.ui).lineLimit(1...4)
                            .padding(8).boxed()
                            .padding(.leading, 26)
                    }
                }
            }
        }
        .opacity(enabled ? 1 : 0.75)
    }

    /// 선택지 한 줄: 동그라미(하나)·네모(여러 개) + 내용. 답을 기다릴 때만 누를 수 있다
    private func row<L: View>(on: Bool, multi: Bool, enabled: Bool, action: @escaping () -> Void, @ViewBuilder label: () -> L) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: multi ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                    .font(.system(size: 15)).foregroundStyle(on ? Theme.primary : Theme.sub)
                    .frame(width: 16).padding(.top, 1)
                label()
                Spacer(minLength: 0)
            }
            .padding(.vertical, 6).padding(.horizontal, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }
}

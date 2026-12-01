import SwiftUI
import AppKit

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

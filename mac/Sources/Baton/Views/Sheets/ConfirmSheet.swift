import SwiftUI

/// 확인 시트(맥 기본 시트). 삭제·나가기처럼 되돌리기 어려운 동작 앞에 쓴다
struct ConfirmSheet: View {
    let title: String
    let message: String?
    let confirmLabel: String
    var danger = false
    /// 있으면 맨 오른쪽 기본 버튼(Enter)으로 둔다. 위험한 확인 버튼은 그 왼쪽으로 가고 Enter 를 받지 않는다
    var safeLabel: String?
    var onSafe: () -> Void = {}
    let onConfirm: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).typo(.heading).foregroundStyle(Theme.text)
            if let message {
                Text(message).typo(.ui).foregroundStyle(Theme.sub)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Spacer()
                Button("취소") { dismiss() }
                    .buttonStyle(.baton(.secondary, .regular))
                    .keyboardShortcut(.cancelAction)
                // 위험한 확인 버튼에는 Enter 를 붙이지 않는다(Enter 는 안전한 버튼이 있으면 그것, 없으면 아무것도 안 함)
                if danger {
                    Button(confirmLabel) { dismiss(); onConfirm() }
                        .buttonStyle(.baton(.danger, .regular))
                } else {
                    Button(confirmLabel) { dismiss(); onConfirm() }
                        .buttonStyle(.baton(.primary, .regular))
                        .keyboardShortcut(.defaultAction)
                }
                if let safeLabel {
                    Button(safeLabel) { dismiss(); onSafe() }
                        .buttonStyle(.baton(.primary, .regular))
                        .keyboardShortcut(.defaultAction)
                }
            }
            .padding(.top, 8)
        }
        .padding(24)
        .frame(width: 400)
        .background(Theme.bg)
        .trackSheet(.confirm)
    }
}

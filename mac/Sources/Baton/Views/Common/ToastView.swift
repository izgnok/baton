import SwiftUI
import Observation

struct ToastView: View {
    let text: String?

    var body: some View {
        if let text {
            Text(text)
                .typo(.ui)
                .foregroundStyle(Theme.bg)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.text))
                .frame(maxWidth: 480)
                .padding(.top, 60) // 머리줄(52) 아래. 아래쪽 입력창을 가리지 않는다
                .allowsHitTesting(false)
                .transition(.move(edge: .top).combined(with: .opacity))
        }
    }
}

/// 토스트 글과 사라지는 시간. 메인 창과 미리보기 창이 각자 하나씩 쓴다
@MainActor @Observable
final class ToastModel {
    private(set) var text: String?
    @ObservationIgnored private var seq = 0

    func show(_ text: String) {
        seq += 1
        let id = seq
        self.text = text
        // 긴 글은 오래 둔다(점검표 UB4)
        let secs: Double = text.count > 40 ? 6 : 2.5
        Task {
            try? await Task.sleep(for: .seconds(secs))
            if id == seq { self.text = nil }
        }
    }
}

/// 토스트를 그리는 자리. 토스트 글은 여기서만 읽어 토스트가 뜨고 질 때 상위 화면 body 가 다시 돌지 않게 한다
struct ToastHost: View {
    let model: ToastModel

    var body: some View {
        ToastView(text: model.text)
            .animation(.easeOut(duration: 0.2), value: model.text)
    }
}

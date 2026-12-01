import SwiftUI

// 화면 곳곳에서 같은 모양으로 쓰는 작은 부품: 배지 · 아바타 · 아이콘 버튼

/// 배지 색 4종. neutral 은 바탕 없는 글자
enum BadgeTone { case neutral, accent, warn, danger }

/// 배지 하나: 높이 20 · 좌우 8 · 12 semibold · Theme.radius
struct Badge: View {
    let text: String
    var tone: BadgeTone = .neutral

    private var colors: (bg: Color, fg: Color) {
        switch tone {
        case .neutral: (.clear, Theme.sub)
        case .accent: (Theme.accentSoft, Theme.accentText)
        case .warn: (Theme.warnSoft, Theme.warnText)
        case .danger: (Theme.dangerSoft, Theme.dangerText)
        }
    }

    var body: some View {
        Text(text)
            .typo(.captionStrong).foregroundStyle(colors.fg)
            .padding(.horizontal, tone == .neutral ? 0 : 8).frame(height: 20)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(colors.bg))
            .fixedSize()
    }
}

/// 이름 첫 글자 동그라미. 내 것은 진녹, 남의 것은 사람별 색
struct Avatar: View {
    let name: String?
    let userId: Int?
    let mine: Bool
    var size: CGFloat = 32

    var body: some View {
        Text(Format.initial(name))
            .font(Fonts.font((size * 0.44).rounded(), .bold)).foregroundStyle(mine ? Theme.onMine : Theme.onPerson)
            .frame(width: size, height: size)
            .background(Circle().fill(mine ? Theme.mine : Theme.personText[Format.personIndex(userId ?? 0)]))
            .accessibilityHidden(true)
    }
}

/// 아이콘 하나짜리 버튼. 닫기 ×·새로고침은 10~12, 입력줄 큰 버튼(filled)은 15
struct IconButton: View {
    let icon: String
    let label: String
    var help: String? = nil
    var iconSize: CGFloat = 12
    var box: CGFloat = 24
    var filled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: iconSize, weight: filled ? .regular : .semibold)).foregroundStyle(Theme.sub)
                .frame(width: box, height: box)
                .background { if filled { RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card) } }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help ?? label)
        .accessibilityLabel(label)
    }
}

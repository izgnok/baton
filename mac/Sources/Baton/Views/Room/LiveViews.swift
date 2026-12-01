import SwiftUI
import AppKit

// SwiftUI TimelineView 는 한 칸만 바뀌어도 창 전체 배치를 다시 돌린다(실행 중 가만히 둬도 CPU 14~26%, 점검 2026-12-01).
// 계속 움직이는 작은 표시는 Core Animation·AppKit 이 직접 그려 SwiftUI 를 깨우지 않는다

/// 차례로 밝아지는 점 세 개(작업 중 표시). 깜빡임은 레이어 애니메이션이라 SwiftUI 갱신이 없다
struct PulseDots: NSViewRepresentable {
    var size: CGFloat = 4
    var spacing: CGFloat = 2

    func makeNSView(context: Context) -> DotsView { DotsView(size: size, spacing: spacing) }
    func updateNSView(_ v: DotsView, context: Context) {}
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: DotsView, context: Context) -> CGSize? {
        CGSize(width: size * 3 + spacing * 2, height: size)
    }

    final class DotsView: NSView {
        private let size: CGFloat
        private let spacing: CGFloat
        private var dots: [CALayer] = []

        init(size: CGFloat, spacing: CGFloat) {
            self.size = size
            self.spacing = spacing
            super.init(frame: .zero)
            wantsLayer = true
            for i in 0..<3 {
                let d = CALayer()
                d.frame = CGRect(x: CGFloat(i) * (size + spacing), y: 0, width: size, height: size)
                d.cornerRadius = size / 2
                d.opacity = 0.35
                layer?.addSublayer(d)
                dots.append(d)
            }
            recolor()
            // 0.4초마다 다음 점이 밝아지는 1.2초 주기(예전 TimelineView 와 같은 박자)
            for (i, d) in dots.enumerated() {
                let a = CAKeyframeAnimation(keyPath: "opacity")
                a.values = [1, 0.35, 0.35, 1]
                a.keyTimes = [0, 0.33, 0.99, 1]
                a.calculationMode = .discrete
                a.duration = 1.2
                a.repeatCount = .infinity
                a.beginTime = CACurrentMediaTime() + Double(i) * 0.4
                a.isRemovedOnCompletion = false
                d.add(a, forKey: "pulse")
            }
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            recolor()
        }

        private func recolor() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                let c = NSColor(Theme.accent).cgColor
                for d in dots { d.backgroundColor = c }
            }
        }
    }
}

/// 지난 시간("12초", "3분 4초"). 1초마다 이 글자만 바꾸고, 글자 폭이 달라질 때만 배치를 다시 한다
struct ElapsedLabel: NSViewRepresentable {
    /// 시작 시각(ms)
    let since: Double
    var size: CGFloat = 13
    var color: Color = Theme.sub

    func makeNSView(context: Context) -> LabelView { LabelView() }

    func updateNSView(_ v: LabelView, context: Context) {
        v.configure(since: since, font: MarkdownStyle.nsFont(size, .regular), color: NSColor(color))
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView v: LabelView, context: Context) -> CGSize? { v.intrinsicContentSize }

    final class LabelView: NSView {
        private let text = CATextLayer()
        private var since: Double = 0
        private var font = NSFont.systemFont(ofSize: 13)
        private var color = NSColor.secondaryLabelColor
        private var timer: Timer?
        private var width: CGFloat = 0

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            text.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
            text.alignmentMode = .left
            layer?.addSublayer(text)
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        func configure(since: Double, font: NSFont, color: NSColor) {
            self.since = since
            self.font = font
            self.color = color
            tick()
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            timer?.invalidate()
            timer = nil
            guard window != nil else { return }
            let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
            t.tolerance = 0.2
            RunLoop.main.add(t, forMode: .common)
            timer = t
            tick()
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            tick()
        }

        override var intrinsicContentSize: NSSize { NSSize(width: width, height: ceil(font.ascender - font.descender + font.leading)) }

        private func tick() {
            let sec = Int((Date().timeIntervalSince1970 * 1000 - since) / 1000)
            let s = RunProgress.elapsedText(max(0, sec))
            var cg = CGColor.black
            effectiveAppearance.performAsCurrentDrawingAppearance { cg = color.cgColor }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            text.string = s
            text.font = font
            text.fontSize = font.pointSize
            text.foregroundColor = cg
            let w = ceil((s as NSString).size(withAttributes: [.font: font]).width)
            text.frame = CGRect(x: 0, y: 0, width: w, height: intrinsicContentSize.height)
            CATransaction.commit()
            if w != width {
                width = w
                invalidateIntrinsicContentSize() // 폭이 바뀔 때(10초·1분 단위)만 배치를 다시 한다
            }
        }

        override var isFlipped: Bool { true }
    }
}

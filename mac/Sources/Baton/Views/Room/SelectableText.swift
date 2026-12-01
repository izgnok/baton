import SwiftUI
import AppKit

/// 고르기 메뉴에서 누른 것
enum TextPick { case quote, side }

private struct TextPickableKey: EnvironmentKey { static let defaultValue = true }

extension EnvironmentValues {
    /// 답 글 고르기 메뉴를 띄울지(사이드 채팅 칸 안의 답은 끈다)
    var textPickable: Bool {
        get { self[TextPickableKey.self] }
        set { self[TextPickableKey.self] = newValue }
    }
}

extension MarkdownStyle {
    /// `apply` 와 같은 규칙을 AppKit 속성으로(고를 수 있는 문단용 NSTextView)
    static func ns(_ source: AttributedString, size: CGFloat, weight: Fonts.Weight, color: Color, sizeOverride: CGFloat? = nil, lineSpacing: CGFloat) -> NSAttributedString {
        let base = sizeOverride ?? size
        let para = NSMutableParagraphStyle()
        para.lineSpacing = lineSpacing
        let out = NSMutableAttributedString()
        for run in source.runs {
            let intent = run.inlinePresentationIntent ?? []
            var font: NSFont
            var attrs: [NSAttributedString.Key: Any] = [.paragraphStyle: para, .foregroundColor: NSColor(color)]
            if intent.contains(.code) {
                font = .monospacedSystemFont(ofSize: base - 1, weight: .regular)
                attrs[.backgroundColor] = NSColor(Theme.card)
            } else {
                let strong = intent.contains(.stronglyEmphasized)
                font = nsFont(base, strong && weight == .regular ? .bold : weight)
            }
            if intent.contains(.emphasized) { font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask) }
            attrs[.font] = font
            if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link { attrs[.link] = link }
            out.append(NSAttributedString(string: String(source[run.range].characters), attributes: attrs))
        }
        return out
    }

    static func nsFont(_ size: CGFloat, _ weight: Fonts.Weight) -> NSFont {
        if Fonts.ready, let f = NSFont(name: weight.psName, size: size) { return f }
        let w: NSFont.Weight = switch weight { case .regular: .regular; case .medium: .medium; case .semibold: .semibold; case .bold: .bold }
        return .systemFont(ofSize: size, weight: w)
    }
}

/// 문단 하나를 고를 수 있게 그린다(편집 불가·배경 투명·높이는 글에 맞춤).
/// 글을 고르고 마우스를 떼면 고른 글 위에 [인용] · [사이드 채팅에서 질문] 메뉴를 띄운다
struct SelectableText: NSViewRepresentable {
    let text: NSAttributedString
    let onOpen: (URL) -> Void
    let onPick: (TextPick, String) -> Void

    func makeNSView(context: Context) -> PickTextView {
        let tv = PickTextView(usingTextLayoutManager: false)
        tv.isEditable = false
        tv.isSelectable = true
        tv.drawsBackground = false
        tv.textContainerInset = .zero
        tv.textContainer?.lineFragmentPadding = 0
        tv.textContainer?.widthTracksTextView = true
        tv.isVerticallyResizable = false
        tv.isHorizontallyResizable = false
        tv.linkTextAttributes = [.foregroundColor: NSColor(Theme.accentText), .underlineStyle: NSUnderlineStyle.single.rawValue, .cursor: NSCursor.pointingHand]
        tv.delegate = context.coordinator
        tv.textStorage?.setAttributedString(text)
        tv.setContentHuggingPriority(.defaultLow, for: .horizontal)
        return tv
    }

    func updateNSView(_ tv: PickTextView, context: Context) {
        context.coordinator.parent = self
        tv.onPick = onPick
        if !(tv.textStorage?.isEqual(to: text) ?? false) { tv.textStorage?.setAttributedString(text) }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView tv: PickTextView, context: Context) -> CGSize? {
        let proposed = proposal.width ?? 400
        let width = max(1, proposed.isFinite ? proposed : 400)
        guard let lm = tv.layoutManager, let tc = tv.textContainer else { return nil }
        // 재는 동안만 폭을 바꾸고 화면에 그린 폭으로 되돌린다(고른 글 위치·메뉴 위치가 지금 배치로 계산되게)
        let shown = tc.containerSize
        tc.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
        lm.ensureLayout(for: tc)
        let height = ceil(lm.usedRect(for: tc).height)
        if tv.bounds.width > 0, shown.width != width { tc.containerSize = shown }
        return CGSize(width: width, height: height)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: SelectableText
        init(_ parent: SelectableText) { self.parent = parent }

        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            let url = (link as? URL) ?? (link as? String).flatMap(URL.init(string:))
            if let url { parent.onOpen(url) }
            return true
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let tv = notification.object as? PickTextView, tv.selectedRange().length == 0 else { return }
            tv.closeMenu()
        }
    }
}

/// 고르기 메뉴를 띄우는 NSTextView. 메뉴는 한 번에 하나, 다른 문단을 누르면 앞 문단의 고르기를 푼다
final class PickTextView: NSTextView {
    var onPick: ((TextPick, String) -> Void)?
    private static weak var active: PickTextView?
    private static var popover: NSPopover?
    private var scrollObserver: NSObjectProtocol?

    override func mouseDown(with event: NSEvent) {
        if let other = Self.active, other !== self { other.setSelectedRange(NSRange(location: 0, length: 0)) }
        Self.active = self
        closeMenu()
        super.mouseDown(with: event) // 고르는 동안 여기서 돈다 — 돌아오면 마우스를 뗀 것
        showMenuForSelection(at: NSEvent.mouseLocation)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { closeMenu(); return } // ESC
        super.keyDown(with: event)
    }

    /// mouse: 마우스를 뗀 화면 위치. SwiftUI 스크롤 안에서는 이 뷰의 좌표가 그려진 자리와 어긋날 수 있어(실측 300px)
    /// 창 최상위 뷰에 마우스 자리(그 줄 높이)를 기준으로 띄운다. nil 이면(캡처) 고른 글 자리
    func showMenuForSelection(at mouse: NSPoint? = nil) {
        let r = selectedRange()
        guard r.length > 0, let onPick, let picked = QuoteText.selection((string as NSString).substring(with: r)), let window else { return }
        let line = firstRect(forCharacterRange: r, actualRange: nil)
        let anchor: NSView
        let rect: NSRect
        if let mouse, let root = window.contentView {
            let h = max(16, line.height)
            anchor = root
            rect = root.convert(window.convertFromScreen(NSRect(x: mouse.x - 1, y: mouse.y - h / 2, width: 2, height: h)), from: nil)
        } else {
            anchor = self
            rect = convert(window.convertFromScreen(line), from: nil)
        }

        let pop = NSPopover()
        pop.behavior = .transient
        pop.animates = false
        pop.contentViewController = NSHostingController(rootView: TextPickMenu { [weak self] kind in
            self?.closeMenu()
            onPick(kind, picked)
        })
        Self.popover = pop
        pop.show(relativeTo: rect, of: anchor, preferredEdge: anchor.isFlipped ? .minY : .maxY) // 위쪽
        // 사용자가 채팅을 스크롤하면 닫는다(답을 따라가는 자동 스크롤에는 닫지 않는다)
        if let scroll = enclosingScrollView {
            scrollObserver = NotificationCenter.default.addObserver(forName: NSScrollView.willStartLiveScrollNotification, object: scroll, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.closeMenu() }
            }
        }
    }

    /// 떠 있는 고르기 메뉴를 닫는다(캡처가 장면을 바꿀 때)
    static func closeAnyMenu() { active?.closeMenu() ?? popover?.close(); popover = nil }

    func closeMenu() {
        if let o = scrollObserver { NotificationCenter.default.removeObserver(o); scrollObserver = nil }
        Self.popover?.close()
        Self.popover = nil
    }
}

private struct TextPickMenu: View {
    let pick: (TextPick) -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button("인용") { pick(.quote) }.buttonStyle(.text).padding(.horizontal, 10)
            Rectangle().fill(Theme.line).frame(width: 1, height: 16)
            Button("사이드 채팅에서 질문") { pick(.side) }.buttonStyle(.text).padding(.horizontal, 10)
        }
        .padding(.vertical, 6)
    }
}

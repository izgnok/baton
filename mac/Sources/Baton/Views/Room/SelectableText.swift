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

/// 방 답 마크다운을 "이어진 글 묶음"과 "따로 그리는 블록"으로 나눈다. 글 묶음은 텍스트 뷰 하나라 여러 문단에 걸쳐 고를 수 있다
enum MarkdownFlow {
    enum Segment {
        /// 문단·목록 항목·인용문·제목이 이어진 것. first: 답의 첫 블록인지(제목 위 여백)
        case flow([MarkdownBlock], first: Bool)
        /// 코드 블록·표·구분선·시각화 줄
        case block(MarkdownBlock, first: Bool)
    }

    static func segments(_ blocks: [MarkdownBlock]) -> [Segment] {
        var out: [Segment] = []
        var run: [MarkdownBlock] = []
        var runFirst = true
        for (i, b) in blocks.enumerated() {
            if isFlow(b) {
                if run.isEmpty { runFirst = i == 0 }
                run.append(b)
            } else {
                if !run.isEmpty { out.append(.flow(run, first: runFirst)); run = [] }
                out.append(.block(b, first: i == 0))
            }
        }
        if !run.isEmpty { out.append(.flow(run, first: runFirst)) }
        return out
    }

    private static func isFlow(_ b: MarkdownBlock) -> Bool {
        switch b {
        case .heading, .listItem, .quote: true
        case .paragraph(let t): VisualLine.match(String(t.characters)) == nil
        default: false
        }
    }
}

extension NSAttributedString.Key {
    /// 인용문 왼쪽 세로줄을 그릴 범위
    static let quoteBar = NSAttributedString.Key("batonQuoteBar")
}

extension MarkdownStyle {
    /// 이어진 글 블록을 문단 하나씩(블록 사이 8, 제목 위 +8)으로 이어 붙인다. 블록 안 줄바꿈은 같은 문단으로(U+2028)
    static func flow(_ blocks: [MarkdownBlock]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (i, b) in blocks.enumerated() {
            let last = i == blocks.count - 1
            let para = NSMutableParagraphStyle()
            let piece: NSMutableAttributedString
            switch b {
            case .heading(let level, let text):
                piece = NSMutableAttributedString(attributedString: ns(SharedMention.linked(text), size: 15, weight: level <= 2 ? .bold : .semibold, color: Theme.text, sizeOverride: level == 1 ? 17 : 15, lineSpacing: 4))
                para.lineSpacing = 4
                if i > 0 { para.paragraphSpacingBefore = 8 }
            case .listItem(let ordered, let index, let depth, let text):
                let lead = CGFloat(depth) * 24
                para.lineSpacing = 5
                para.firstLineHeadIndent = lead
                para.headIndent = lead + 28
                para.tabStops = [NSTextTab(textAlignment: .right, location: lead + 24), NSTextTab(textAlignment: .left, location: lead + 28)]
                piece = NSMutableAttributedString(string: "\t\(ordered ? "\(index)." : (depth == 0 ? "•" : "◦"))\t",
                                                  attributes: [.font: nsFont(15, .regular), .foregroundColor: NSColor(Theme.sub)])
                piece.append(ns(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.text, lineSpacing: 5))
            case .quote(let text):
                piece = NSMutableAttributedString(attributedString: ns(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.sub, lineSpacing: 5))
                para.lineSpacing = 5
                para.firstLineHeadIndent = 15
                para.headIndent = 15
                piece.addAttribute(.quoteBar, value: true, range: NSRange(location: 0, length: piece.length))
            case .paragraph(let text):
                piece = NSMutableAttributedString(attributedString: ns(SharedMention.linked(text), size: 15, weight: .regular, color: Theme.text, lineSpacing: 5))
                para.lineSpacing = 5
            default:
                continue
            }
            piece.mutableString.replaceOccurrences(of: "\n", with: "\u{2028}", options: [], range: NSRange(location: 0, length: piece.length))
            if !last {
                para.paragraphSpacing = 8
                piece.append(NSAttributedString(string: "\n", attributes: piece.length > 0 ? piece.attributes(at: piece.length - 1, effectiveRange: nil) : [:]))
            }
            piece.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: piece.length))
            out.append(piece)
        }
        return out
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
            PickTextView.closeAnyMenu()
        }
    }
}

/// 고르기 메뉴를 띄우는 NSTextView. 메뉴는 한 번에 하나, 다른 문단을 누르면 앞 문단의 고르기를 푼다
final class PickTextView: NSTextView {
    var onPick: ((TextPick, String) -> Void)?
    private static weak var active: PickTextView?

    override func mouseDown(with event: NSEvent) {
        if let other = Self.active, other !== self { other.setSelectedRange(NSRange(location: 0, length: 0)) }
        Self.active = self
        TextPickPanel.close()
        super.mouseDown(with: event) // 고르는 동안 여기서 돈다 — 돌아오면 마우스를 뗀 것
        showMenuForSelection(at: NSEvent.mouseLocation)
    }

    /// mouse: 마우스를 뗀 화면 위치(그 줄 위에 띄운다). nil 이면(캡처) 고른 글 첫 줄 자리
    func showMenuForSelection(at mouse: NSPoint? = nil) {
        let r = selectedRange()
        // 목록 기호 앞뒤 탭·블록 안 줄바꿈(U+2028)을 글로 되돌린다
        let raw = (string as NSString).substring(with: r)
            .replacingOccurrences(of: "\u{2028}", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.hasPrefix("\t") ? $0.drop(while: { $0 == "\t" }).replacingOccurrences(of: "\t", with: " ") : $0.replacingOccurrences(of: "\t", with: " ") }
            .joined(separator: "\n")
        guard r.length > 0, let onPick, let picked = QuoteText.selection(raw), let window else { return }
        // SwiftUI 스크롤 안에서는 이 뷰의 좌표·NSPopover 위치가 그려진 자리와 어긋난다(실측 300~400px) → 화면 좌표에 직접 놓는다
        let at = mouse ?? { let l = firstRect(forCharacterRange: r, actualRange: nil); return NSPoint(x: l.midX, y: l.midY) }()
        TextPickPanel.show(above: at, in: window, scroll: enclosingScrollView) { kind in onPick(kind, picked) }
    }

    /// 인용문 왼쪽 세로줄(3px)
    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        guard let storage = textStorage, let lm = layoutManager, let tc = textContainer else { return }
        NSColor(Theme.line).setFill()
        storage.enumerateAttribute(.quoteBar, in: NSRange(location: 0, length: storage.length)) { v, range, _ in
            guard v != nil else { return }
            let box = lm.boundingRect(forGlyphRange: lm.glyphRange(forCharacterRange: range, actualCharacterRange: nil), in: tc)
            NSRect(x: textContainerOrigin.x, y: box.minY + textContainerOrigin.y, width: 3, height: box.height).fill()
        }
    }

    /// 떠 있는 고르기 메뉴를 닫는다(캡처가 장면을 바꿀 때)
    static func closeAnyMenu() { TextPickPanel.close() }
}

/// 고르기 메뉴 창(테두리 없는 작은 창, 본 창의 자식). 바깥 누르기·ESC·사용자 스크롤·창 비활성에 닫는다
@MainActor
private enum TextPickPanel {
    private static var panel: NSPanel?
    private static var monitors: [Any] = []
    private static var observers: [NSObjectProtocol] = []

    static func show(above point: NSPoint, in window: NSWindow, scroll: NSScrollView?, pick: @escaping (TextPick) -> Void) {
        close()
        let host = NSHostingView(rootView: TextPickMenu { kind in close(); pick(kind) })
        host.frame.size = host.fittingSize
        let size = host.fittingSize
        let p = NSPanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.contentView = host
        // 마우스 자리 줄(약 20px) 위로 띄우고, 본 창 밖으로 나가지 않게 가로를 맞춘다
        let f = window.frame
        let x = min(max(point.x - size.width / 2, f.minX + 8), f.maxX - size.width - 8)
        p.setFrameOrigin(NSPoint(x: x, y: point.y + 14))
        window.addChildWindow(p, ordered: .above)
        panel = p

        monitors.append(NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { e in
            if e.window !== panel { close() }
            return e
        } as Any)
        monitors.append(NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
            if e.keyCode == 53, panel != nil { close(); return nil } // ESC
            return e
        } as Any)
        if let scroll {
            observers.append(NotificationCenter.default.addObserver(forName: NSScrollView.willStartLiveScrollNotification, object: scroll, queue: .main) { _ in
                MainActor.assumeIsolated { close() }
            })
        }
        observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { _ in
            MainActor.assumeIsolated { close() }
        })
    }

    static func close() {
        for m in monitors { NSEvent.removeMonitor(m) }
        monitors = []
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        if let p = panel { p.parent?.removeChildWindow(p); p.orderOut(nil) }
        panel = nil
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
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.panel))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.line, lineWidth: 1))
    }
}

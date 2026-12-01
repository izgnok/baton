import SwiftUI
import AppKit

private struct SelKeyKey: EnvironmentKey { static let defaultValue: SelKey? = nil }

extension EnvironmentValues {
    /// 채팅 고르기에서 이 자리의 조각 key(줄 id + 줄 안 경로). nil 이면 채팅 밖(고르기 관리자에 안 붙는다)
    var selKey: SelKey? {
        get { self[SelKeyKey.self] }
        set { self[SelKeyKey.self] = newValue }
    }
}

/// 채팅 안 글 조각을 그린다(편집 불가·배경 투명·높이는 글에 맞춤). 방의 채팅 고르기 관리자에 붙어
/// 드래그가 조각·줄을 넘어 이어지고, 고른 범위는 관리자 값으로 직접 칠한다
struct SelectableText: NSViewRepresentable {
    let text: NSAttributedString
    /// false: 줄바꿈 없이 한 줄씩(코드 블록, 가로 스크롤 안)
    var wraps = true
    /// true: 글 폭만큼만 차지한다(말풍선)
    var hug = false
    var linkColor: Color = Theme.accentText
    /// 고른 범위 바탕. nil 이면 포인트 색 옅게(진녹 말풍선 위에서는 글자색 옅게 넘긴다)
    var selectionFill: Color? = nil
    @Environment(RoomModel.self) private var room: RoomModel?
    @Environment(\.selKey) private var key
    @Environment(\.openURL) private var openURL

    func makeNSView(context: Context) -> PickTextView {
        let tv = PickTextView(usingTextLayoutManager: false)
        tv.isEditable = false
        tv.isSelectable = true
        tv.drawsBackground = false
        tv.textContainerInset = .zero
        tv.textContainer?.lineFragmentPadding = 0
        tv.textContainer?.widthTracksTextView = wraps
        tv.isVerticallyResizable = false
        tv.isHorizontallyResizable = false
        tv.linkTextAttributes = [.foregroundColor: NSColor(linkColor), .underlineStyle: NSUnderlineStyle.single.rawValue, .cursor: NSCursor.pointingHand]
        if !wraps { tv.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude) }
        tv.setText(text)
        tv.setContentHuggingPriority(.defaultLow, for: .horizontal)
        update(tv)
        return tv
    }

    func updateNSView(_ tv: PickTextView, context: Context) {
        // 방 모델이 기억해 둔 같은 글(같은 객체)이면 비교하지 않는다
        if tv.source !== text, !(tv.textStorage?.isEqual(to: text) ?? false) { tv.setText(text) }
        update(tv)
    }

    private func update(_ tv: PickTextView) {
        let open = openURL
        tv.onOpen = { open($0) }
        tv.selectionFill = selectionFill ?? Theme.accent.opacity(0.25)
        tv.attach(selection: room?.selection, key: key)
    }

    static func dismantleNSView(_ tv: PickTextView, coordinator: ()) { tv.attach(selection: nil, key: nil) }

    /// 그려 둔 배치는 건드리지 않고 글만으로 잰다. SwiftUI 는 한 뷰에 여러 폭으로 묻기 때문에 폭별로 기억한다(글이 바뀌면 비움).
    /// 채팅 조각은 방의 고르기 관리자에도 기억해, 스크롤로 뷰가 다시 만들어져도 다시 재지 않는다
    func sizeThatFits(_ proposal: ProposedViewSize, nsView tv: PickTextView, context: Context) -> CGSize? {
        guard let text = tv.textStorage else { return nil }
        let proposed = proposal.width ?? 400
        let width = wraps ? max(1, proposed.isFinite ? proposed : 400) : .greatestFiniteMagnitude
        let key = wraps ? Int(width * 2) : -1
        if let s = tv.sizeCache[key] { return s }
        let shared = tv.key.flatMap { k in tv.selection.map { (k, $0) } }
        if let (k, sel) = shared, let s = sel.size(k, length: text.length, hash: tv.textHash, width: key) {
            tv.sizeCache[key] = s
            return s
        }
        let r = text.boundingRect(with: NSSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading])
        let w = wraps && !hug ? width : min(width, ceil(r.width) + 1)
        let size = CGSize(width: w, height: max(1, ceil(r.height)))
        tv.sizeCache[key] = size
        if let (k, sel) = shared { sel.setSize(size, k, length: text.length, hash: tv.textHash, width: key) }
        return size
    }
}

/// 채팅 글 조각 뷰. 누르고 끌면 마우스 아래 조각으로 끝점을 옮기며(채팅 끝에 닿으면 자동 스크롤) 줄을 넘어 고른다.
/// 두 번 누르면 단어, 세 번 누르면 문단. 놓으면 마우스 자리 위에 [인용]·[사이드 채팅에서 질문] 메뉴
final class PickTextView: NSTextView {
    var onOpen: ((URL) -> Void)?
    var selectionFill: Color = Theme.accent.opacity(0.25)
    private(set) weak var selection: ChatSelection?
    private(set) var key: SelKey?
    /// 폭(×2) → 잰 크기. 줄바꿈 없는 조각은 -1
    var sizeCache: [Int: CGSize] = [:]
    /// 마지막으로 넣은 글(같은 객체면 다시 비교하지 않는다)
    private(set) weak var source: NSAttributedString?
    /// 글 해시(방 단위 크기 기억이 같은 글인지 본다)
    private(set) var textHash = 0

    func setText(_ text: NSAttributedString) {
        textStorage?.setAttributedString(text)
        source = text
        textHash = text.string.hashValue
        sizeCache = [:]
    }

    func attach(selection: ChatSelection?, key: SelKey?) {
        guard self.selection !== selection || self.key != key else { return }
        self.selection?.unregister(self)
        self.selection = selection
        self.key = key
        if let selection, key != nil { selection.register(self) }
        needsDisplay = true
    }

    /// 채팅 고르기에 붙은 조각의 원문(목록 탭·문단 안 줄바꿈 U+2028 을 글로 되돌림)
    var plainText: String {
        string.replacingOccurrences(of: "\u{2028}", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.hasPrefix("\t") ? $0.drop(while: { $0 == "\t" }).replacingOccurrences(of: "\t", with: " ") : $0.replacingOccurrences(of: "\t", with: " ") }
            .joined(separator: "\n")
    }

    private func index(atWindow p: NSPoint) -> Int {
        characterIndexForInsertion(at: convert(p, from: nil))
    }

    override func mouseDown(with event: NSEvent) {
        guard let selection, let key, let window else { return super.mouseDown(with: event) }
        TextPickPanel.close()
        window.makeFirstResponder(self)
        let i = index(atWindow: event.locationInWindow)
        if event.clickCount >= 2 { // 단어·문단
            let r = selectionRange(forProposedRange: NSRange(location: min(i, (string as NSString).length), length: 0),
                                   granularity: event.clickCount == 2 ? .selectByWord : .selectByParagraph)
            selection.begin(SelPoint(key, r.location))
            selection.extend(SelPoint(key, r.location + r.length))
            showMenu(at: NSEvent.mouseLocation)
            return
        }
        selection.begin(SelPoint(key, i))
        selection.dragging = true
        defer { selection.dragging = false }
        var moved = false
        var lastDrag = event
        let scroll = outerScrollView
        NSEvent.startPeriodicEvents(afterDelay: 0.05, withPeriod: 0.05)
        defer { NSEvent.stopPeriodicEvents() }
        loop: while let e = window.nextEvent(matching: [.leftMouseDragged, .leftMouseUp, .periodic]) {
            switch e.type {
            case .leftMouseDragged:
                moved = true
                lastDrag = e
                track(e.locationInWindow, in: window)
            case .periodic:
                // 채팅 칸 위·아래 밖으로 끌고 있으면 그쪽으로 스크롤하며 계속 고른다
                if moved, let clip = scroll?.contentView, clip.autoscroll(with: lastDrag) { track(lastDrag.locationInWindow, in: window) }
            default:
                break loop
            }
        }
        if !moved {
            selection.clear()
            if let url = link(at: i) { onOpen?(url) }
            return
        }
        if !selection.isEmpty { showMenu(at: NSEvent.mouseLocation) }
    }

    /// 마우스 아래 조각으로 끝점을 옮긴다(조각이 아닌 곳이면 그대로)
    private func track(_ p: NSPoint, in window: NSWindow) {
        guard let root = window.contentView, let selection else { return }
        var v = root.hitTest(root.superview?.convert(p, from: nil) ?? p)
        while let cur = v, !(cur is PickTextView) { v = cur.superview }
        guard let tv = v as? PickTextView, tv.selection === selection, let k = tv.key else { return }
        selection.extend(SelPoint(k, tv.index(atWindow: p)))
    }

    private var outerScrollView: NSScrollView? {
        var s = enclosingScrollView
        while let up = s?.enclosingScrollView { s = up }
        return s
    }

    private func link(at i: Int) -> URL? {
        guard let storage = textStorage, i < storage.length else { return nil }
        let v = storage.attribute(.link, at: i, effectiveRange: nil)
        return (v as? URL) ?? (v as? String).flatMap(URL.init(string:))
    }

    /// mouse: 마우스를 뗀 화면 위치(그 줄 위에 띄운다). nil 이면(캡처) 이 조각의 고른 글 첫 줄 자리
    func showMenu(at mouse: NSPoint? = nil) {
        guard let selection, let window, QuoteText.selection(selection.text) != nil else { return }
        // SwiftUI 스크롤 안에서는 이 뷰의 좌표·NSPopover 위치가 그려진 자리와 어긋난다(실측 300~400px) → 화면 좌표에 직접 놓는다
        let at = mouse ?? {
            let r = key.flatMap { selection.range(of: $0, length: (string as NSString).length) } ?? NSRange(location: 0, length: 0)
            let l = firstRect(forCharacterRange: r, actualRange: nil)
            return NSPoint(x: l.midX, y: l.midY)
        }()
        TextPickPanel.show(above: at, in: window, scroll: outerScrollView) { kind in selection.pick(kind) }
    }

    override func copy(_ sender: Any?) {
        guard let selection, !selection.isEmpty else { return super.copy(sender) }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(selection.text, forType: .string)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53, let selection, !selection.isEmpty { TextPickPanel.close(); selection.clear(); return } // ESC
        super.keyDown(with: event)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard let selection, !selection.isEmpty else { return super.menu(for: event) }
        let m = NSMenu()
        m.addItem(withTitle: "복사", action: #selector(copy(_:)), keyEquivalent: "")
        m.addItem(ClosureMenuItem("인용") { selection.pick(.quote) })
        m.addItem(ClosureMenuItem("사이드 채팅에서 질문") { selection.pick(.side) })
        return m
    }

    /// 고른 범위(관리자 값)와 인용문 왼쪽 세로줄(3px)을 직접 그린다. NSTextView 자체 고르기는 쓰지 않는다(조각마다 따로라 줄을 못 넘는다)
    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        guard let storage = textStorage, let lm = layoutManager, let tc = textContainer else { return }
        let origin = textContainerOrigin
        if let selection, let key, let r = selection.range(of: key, length: storage.length) {
            (window?.isKeyWindow == true ? NSColor(selectionFill) : NSColor.unemphasizedSelectedTextBackgroundColor).setFill()
            let glyphs = lm.glyphRange(forCharacterRange: r, actualCharacterRange: nil)
            lm.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: glyphs, in: tc) { box, _ in
                box.offsetBy(dx: origin.x, dy: origin.y).fill()
            }
        }
        NSColor(Theme.line).setFill()
        storage.enumerateAttribute(.quoteBar, in: NSRange(location: 0, length: storage.length)) { v, range, _ in
            guard v != nil else { return }
            let box = lm.boundingRect(forGlyphRange: lm.glyphRange(forCharacterRange: range, actualCharacterRange: nil), in: tc)
            NSRect(x: origin.x, y: box.minY + origin.y, width: 3, height: box.height).fill()
        }
    }

    /// 떠 있는 고르기 메뉴를 닫는다(캡처가 장면을 바꿀 때)
    static func closeAnyMenu() { TextPickPanel.close() }
}

/// 누르면 closure 를 부르는 메뉴 항목
private final class ClosureMenuItem: NSMenuItem {
    private let run: () -> Void

    init(_ title: String, _ run: @escaping () -> Void) {
        self.run = run
        super.init(title: title, action: #selector(fire), keyEquivalent: "")
        target = self
    }

    required init(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    @objc private func fire() { run() }
}

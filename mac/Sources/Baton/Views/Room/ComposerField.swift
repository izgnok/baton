import AppKit
import SwiftUI

/// 입력칸 NSTextView. 포커스가 오가는 것을 알린다
private final class FieldTextView: NSTextView {
    var onFocus: ((Bool) -> Void)?
    var onPasteFiles: (([URL]) -> Void)?
    var onPasteImage: ((Data) -> Void)?

    /// ⌘V: Finder 에서 복사한 파일이나 클립보드 이미지(같이 온 글이 주소뿐일 때도)는 첨부로, 글은 기본 붙여넣기
    override func paste(_ sender: Any?) {
        let pb = NSPasteboard.general
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            onPasteFiles?(urls)
        } else if Complete.pasteAsImage(text: pb.string(forType: .string)), let png = Self.clipboardPNG(pb) {
            onPasteImage?(png)
        } else {
            super.paste(sender)
        }
    }

    /// 서식 없는 입력칸은 클립보드에 글이 없으면 [붙여넣기] 를 꺼 버려 ⌘V 가 paste 까지 오지 않는다(화면 캡처 복사 등) → 이미지·파일이 있으면 켠다
    override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), Self.hasAttachable { return true }
        return super.validateUserInterfaceItem(item)
    }

    /// 메뉴(⌘V·우클릭)는 이쪽으로도 묻는다
    override func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(paste(_:)), Self.hasAttachable { return true }
        return super.validateMenuItem(item)
    }

    private static var hasAttachable: Bool {
        let pb = NSPasteboard.general
        return pb.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
            || pb.canReadObject(forClasses: [NSImage.self], options: nil)
    }

    /// PNG 는 그대로, 그 밖의 형식(TIFF·JPEG·HEIC·PDF 등)은 PNG 로 바꾼다
    private static func clipboardPNG(_ pb: NSPasteboard) -> Data? {
        if let d = pb.data(forType: .png) { return d }
        guard pb.canReadObject(forClasses: [NSImage.self], options: nil), let img = NSImage(pasteboard: pb),
              let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocus?(true) }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onFocus?(false) }
        return ok
    }
}

/// 여러 줄 입력칸: 최소 36 · 최대 160 으로 자동 늘어난다. SwiftUI TextEditor 는 Enter/Shift+Enter 구분·캐럿 위치·한글 조합 확인이 안 돼 NSTextView 를 쓴다
struct ComposerField: NSViewRepresentable {
    let model: ComposerModel

    static let minHeight: CGFloat = 36
    static let maxHeight: CGFloat = 160
    private static let padX: CGFloat = 12

    private static let font = NSFont(name: Fonts.Weight.regular.psName, size: 15) ?? .systemFont(ofSize: 15)
    private static let textColor = Theme.nsText

    func makeCoordinator() -> Coordinator { Coordinator(model) }

    func makeNSView(context: Context) -> NSScrollView {
        // TextKit 1 로 만든다(높이를 layoutManager 로 잰다)
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: NSSize(width: 400, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)

        let tv = FieldTextView(frame: .zero, textContainer: container)
        tv.delegate = context.coordinator
        tv.isRichText = false
        tv.allowsUndo = true
        tv.drawsBackground = false
        tv.font = Self.font
        tv.textColor = Self.textColor
        tv.insertionPointColor = Self.textColor
        tv.typingAttributes = Self.attributes
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticTextReplacementEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.isContinuousSpellCheckingEnabled = false
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.autoresizingMask = NSView.AutoresizingMask.width
        // 글이 늘면 텍스트 뷰 자체가 아래로 자라야 잘리지 않는다(없으면 처음 높이에 묶여 윗줄·아랫줄이 잘려 보임)
        tv.minSize = NSSize(width: 0, height: Self.minHeight)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        container.heightTracksTextView = false
        tv.textContainerInset = NSSize(width: Self.padX, height: ((Self.minHeight - layout.defaultLineHeight(for: Self.font)) / 2).rounded())
        tv.setAccessibilityLabel("메시지 입력")
        tv.onFocus = { [weak c = context.coordinator] on in c?.focusChanged(on) }
        tv.onPasteFiles = { [weak c = context.coordinator] urls in c?.model.addFiles(urls) }
        tv.onPasteImage = { [weak c = context.coordinator] png in c?.model.addImage(png) }
        context.coordinator.textView = tv
        model.finishComposition = { [weak c = context.coordinator] in c?.finishComposition() }
        // 창 폭이 바뀌어 줄바꿈이 달라지면 높이를 다시 잰다
        tv.postsFrameChangedNotifications = true
        NotificationCenter.default.addObserver(context.coordinator, selector: #selector(Coordinator.frameChanged(_:)),
                                               name: NSView.frameDidChangeNotification, object: tv)

        let scroll = NSScrollView()
        scroll.documentView = tv
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        return scroll
    }

    private static var attributes: [NSAttributedString.Key: Any] { [.font: font, .foregroundColor: textColor] }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tv = scroll.documentView as? FieldTextView else { return }
        let c = context.coordinator
        c.model = model
        if c.pushed != model.pushSerial { // 모델이 글을 바꿨다
            c.pushed = model.pushSerial
            c.pushing = true
            c.finishComposition(report: false) // 조합 중이던 글자가 갈아 끼운 글 뒤에 다시 들어오지 않게
            let full = NSRange(location: 0, length: (tv.string as NSString).length)
            tv.textStorage?.replaceCharacters(in: full, with: NSAttributedString(string: model.text, attributes: Self.attributes))
            tv.setSelectedRange(NSRange(location: min(model.caret, (tv.string as NSString).length), length: 0))
            c.pushing = false
            c.measure()
        }
        if c.focusServed != model.focusSerial {
            c.focusServed = model.focusSerial
            DispatchQueue.main.async { tv.window?.makeFirstResponder(tv) }
        }
    }

    /// 지금 폭에서 글이 차지하는 칸 높이(36~160)
    static func fitHeight(_ tv: NSTextView) -> CGFloat {
        guard let layout = tv.layoutManager, let container = tv.textContainer else { return minHeight }
        layout.ensureLayout(for: container)
        let h = ceil(layout.usedRect(for: container).height + tv.textContainerInset.height * 2)
        return min(maxHeight, max(minHeight, h))
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView scroll: NSScrollView, context: Context) -> CGSize? {
        // 폭은 받은 만큼만(글 길이로 넓어지지 않게), 높이는 모델 값(글이 바뀔 때 Coordinator 가 잰다)
        CGSize(width: proposal.width ?? 0, height: model.fieldHeight)
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var model: ComposerModel
        weak var textView: NSTextView?
        /// -1: 새로 만든 입력칸은 처음 한 번 모델 글을 받아 온다(다른 방에 갔다 오면 칸이 새로 만들어진다 — 쓰던 글 유지)
        var pushed = -1
        var focusServed = 0
        var pushing = false

        init(_ model: ComposerModel) { self.model = model }

        func focusChanged(_ on: Bool) {
            model.focused = on
            if !on { model.blurred() }
        }

        func textDidChange(_ n: Notification) {
            report()
            measure()
        }

        @objc func frameChanged(_ n: Notification) { measure() }

        /// 글에 맞춰 칸 높이를 다시 재서 모델에 알리고, 커서 줄이 보이게 스크롤한다
        func measure() {
            guard let tv = textView else { return }
            let h = ComposerField.fitHeight(tv)
            if model.fieldHeight != h { model.fieldHeight = h }
            DispatchQueue.main.async { tv.scrollRangeToVisible(tv.selectedRange()) }
        }

        /// 한글 조합 중이면 지금 글자를 글로 확정하고 입력기 상태를 비운다
        func finishComposition(report doReport: Bool = true) {
            guard let tv = textView, tv.hasMarkedText() else { return }
            tv.unmarkText()
            tv.inputContext?.discardMarkedText()
            if doReport { report() }
        }

        func textViewDidChangeSelection(_ n: Notification) { report() }

        private func report() {
            guard !pushing, let tv = textView else { return }
            model.edited(text: tv.string, caret: tv.selectedRange().location)
        }

        func textView(_ tv: NSTextView, doCommandBy command: Selector) -> Bool {
            if tv.hasMarkedText() { return false } // 한글 조합 중에는 키를 입력기에 맡긴다(Enter 는 조합 확정일 뿐 보내지 않는다)
            switch command {
            case #selector(NSResponder.insertNewline(_:)):
                if model.isOpen { model.choose(model.selected); return true }
                let flags = NSApp.currentEvent?.modifierFlags ?? []
                if flags.contains(.shift) || flags.contains(.option) {
                    tv.insertNewlineIgnoringFieldEditor(nil) // Shift+Enter 는 줄바꿈
                } else {
                    model.send()
                }
                return true
            case #selector(NSResponder.insertTab(_:)):
                // 자동완성이 열려 있으면 고르기, 아니면 [Claude/사람] 전환
                if model.isOpen { model.choose(model.selected) } else { model.setMode(model.mode == .claude ? .human : .claude) }
                return true
            case #selector(NSResponder.moveDown(_:)):
                guard model.isOpen else { return false }
                model.move(1)
                return true
            case #selector(NSResponder.moveUp(_:)):
                guard model.isOpen else { return false }
                model.move(-1)
                return true
            case #selector(NSResponder.cancelOperation(_:)):
                guard model.isOpen else { return false }
                model.close()
                return true
            default:
                return false
            }
        }
    }
}

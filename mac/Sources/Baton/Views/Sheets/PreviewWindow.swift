import SwiftUI
import AppKit
import WebKit
import PDFKit

// MARK: 상태

/// 미리보기 창 하나의 상태. 보기(읽기 전용 렌더)와 편집(글 파일만)을 오간다
@MainActor @Observable
final class PreviewState {
    enum Content {
        case markdown([MarkdownBlock], cut: Bool)
        case html(String)
        case plain(String, cut: Bool)
        case image(NSImage)
        case pdf(PDFDocument)
        case unsupported
        /// 커서 미리보기로 읽지 않은 파일(기본 앱으로 열기)
        case tooBig
    }
    enum Mode { case view, edit }
    /// 저장하지 않은 변경이 있을 때 확인을 받는 동작
    enum Pending: Identifiable {
        case close, toView
        var id: Int { self == .close ? 0 : 1 }
    }

    let room: RoomModel
    let path: String
    let kind: PanelText.FileKind
    var content: Content?
    var mode = Mode.view
    var draft = ""
    var edit = PreviewEdit.State.notText
    var pending: Pending?
    /// 이 창 안에만 띄우는 토스트(메인 창 토스트와 겹치지 않게)
    let toasts = ToastModel()
    /// 보기 내용을 바꿀 때마다 올라간다(HTML 뷰를 다시 만들게)
    private(set) var version = 0
    /// 마지막으로 읽거나 저장한 글. draft 와 다르면 저장 안 한 변경이 있다
    private var saved = ""
    @ObservationIgnored private var fileURL: URL?
    @ObservationIgnored private var data = Data()
    /// 지금 그린 내용을 읽은 파일의 표식. 같으면 다시 읽지 않는다
    @ObservationIgnored private var signature: FileSignature?
    /// 읽기 일련번호. 읽는 동안 더 새 읽기가 시작됐으면 이 결과는 버린다(늦게 끝난 옛 읽기가 새 내용을 덮지 않게)
    @ObservationIgnored private var readSerial = 0
    /// 코어의 미리보기 한도(service.js PREVIEW_MAX)
    private static let readMax = 50 * 1024 * 1024
    /// 창을 확인 없이 닫는다(창 쪽이 채운다)
    @ObservationIgnored var forceClose: (() -> Void)?

    init(room: RoomModel, path: String) {
        self.room = room
        self.path = path
        kind = PanelText.fileKind(path)
    }

    var dirty: Bool { mode == .edit && draft != saved }

    /// 처음 열 때(initial)는 내 맥 공유 폴더의 파일 경로도 알아 둔다. 실패하면 req 가 이유를 토스트로 알린다
    func load(initial: Bool) async {
        if initial {
            guard let r = try? await room.req("openShared", ["path": .string(path)]), let p = r["path"]?.string else {
                forceClose?()
                return
            }
            fileURL = URL(fileURLWithPath: p)
        }
        readSerial += 1
        let serial = readSerial
        guard let j = try? await room.req("readShared", ["path": .string(path)], toast: initial) else {
            if initial { forceClose?() }
            return
        }
        guard serial == readSerial else { return }
        if j["tooBig"]?.bool == true { content = .tooBig; edit = .notText; return }
        guard let d = j["base64"]?.string.flatMap({ Data(base64Encoded: $0) }) else {
            if initial { forceClose?() }
            return
        }
        // 편집 중이면 그대로 둔다(저장할 때 공유 폴더 동기화가 충돌을 처리)
        if mode == .edit || (!initial && d == data) { return }
        show(d)
        signature = fileURL.flatMap { FileSignature(path: $0.path) }
    }

    /// 공유 파일이 바뀌었다는 알림: 내 맥 사본의 크기·수정 시각이 그대로면 아무것도 안 하고, 바뀌었으면 사본을 백그라운드에서 직접 읽는다
    /// (코어를 거치는 base64 는 큰 파일에서 알림 처리를 막고 메모리를 크게 쓴다). 사본이 없으면 예전처럼 코어에 읽어 달라고 한다.
    /// 코어의 공유 폴더 동기화가 알림보다 늦을 수 있어 그대로였으면 한 번 더 본다(`retry`)
    func refresh(retry: Bool = true) async {
        guard mode == .view else { return }
        guard let url = fileURL, let sig = FileSignature(path: url.path) else { return await load(initial: false) }
        if sig == signature {
            guard retry else { return }
            try? await Task.sleep(for: .seconds(1.5))
            return await refresh(retry: false)
        }
        if sig.size > Self.readMax { content = .tooBig; edit = .notText; signature = sig; return }
        readSerial += 1
        let serial = readSerial
        let d = await Task.detached { try? Data(contentsOf: url) }.value
        // 읽는 사이 편집을 시작했거나 더 새 읽기가 시작됐으면 그대로 둔다
        guard let d, mode == .view, serial == readSerial else { return }
        signature = sig
        if d != data { show(d) }
    }

    private func show(_ d: Data) {
        data = d
        edit = PreviewEdit.state(kind: kind, data: d)
        content = VisualPage.isOutputsHTML(path) ? .html(VisualPage.html(path: path, data: d)) : Self.content(kind: kind, data: d)
        version += 1
    }

    private static func content(kind: PanelText.FileKind, data: Data) -> Content {
        switch kind {
        case .html:
            return .html(String(decoding: data, as: UTF8.self))
        case .markdown:
            let r = PreviewText.decode(data)
            return .markdown(markdownBlocks(r.text), cut: r.cut)
        case .image:
            return NSImage(data: data).map(Content.image) ?? .unsupported
        case .pdf:
            return PDFDocument(data: data).map(Content.pdf) ?? .unsupported
        case .other:
            if PanelText.isBinary(data) { return .unsupported }
            let r = PreviewText.decode(data)
            return .plain(r.text, cut: r.cut)
        }
    }

    func setMode(_ m: Mode) {
        guard m != mode else { return }
        if m == .edit {
            guard edit == .editable, let t = PreviewEdit.text(data) else { return }
            draft = t
            saved = t
            mode = .edit
        } else if dirty {
            pending = .toView
        } else {
            mode = .view
        }
    }

    func discardAndView() {
        draft = saved
        mode = .view
    }

    /// 내 맥 공유 폴더의 파일을 덮어쓴다. 올리는 일은 코어의 공유 폴더 동기화가 한다(충돌이면 "내 수정" 사본)
    @discardableResult
    func save() -> Bool {
        guard dirty, let url = fileURL else { return false }
        do { try PreviewEdit.save(draft, to: url) } catch {
            toast("저장하지 못했어요")
            return false
        }
        saved = draft
        show(Data(draft.utf8))
        signature = FileSignature(path: url.path)
        toast(PreviewEdit.savedToast)
        // 폴더 감시가 1.5초 뒤 올리지만 바로 올린다
        Task { _ = try? await room.req("listShared", toast: false) }
        return true
    }

    private func toast(_ text: String) { toasts.show(text) }
}

// MARK: 창 관리

/// ESC 로 닫히는 미리보기 창(저장 안 한 변경이 있으면 windowShouldClose 가 창 안에서 확인을 받는다)
private final class EscClosableWindow: NSWindow {
    override func cancelOperation(_ sender: Any?) { performClose(sender) }
}

/// 공유 파일 미리보기 창들. 같은 방의 같은 파일은 그 창을 앞으로, 다른 파일이면 새 창
@MainActor
final class PreviewWindows {
    static let shared = PreviewWindows()
    private static let frameName = "BatonPreview"

    private final class Item: NSObject, NSWindowDelegate {
        let room: RoomModel
        let state: PreviewState
        let window: NSWindow
        var onClosed: ((Item) -> Void)?

        init(room: RoomModel, state: PreviewState, window: NSWindow) {
            self.room = room
            self.state = state
            self.window = window
        }

        /// 저장하지 않은 변경이 있으면 닫지 않고 창 안에서 확인을 받는다
        func windowShouldClose(_ sender: NSWindow) -> Bool {
            if state.dirty { state.pending = .close; return false }
            return true
        }

        func windowWillClose(_ notification: Notification) { onClosed?(self) }
    }

    private var items: [Item] = []

    var windows: [NSWindow] { items.map(\.window) }
    func isPreview(_ w: NSWindow) -> Bool { items.contains { $0.window === w } }

    func open(room: RoomModel, path: String) {
        if let it = items.first(where: { $0.room === room && $0.state.path == path }) {
            it.window.makeKeyAndOrderFront(nil)
            return
        }
        let state = PreviewState(room: room, path: path)
        let hosting = NSHostingController(rootView: PreviewView(state: state).environment(room.app))
        hosting.sizingOptions = [] // 창 크기는 아래 값으로만 정한다
        let w = EscClosableWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 680),
                         styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        w.contentViewController = hosting
        w.title = PreviewText.name(path)
        w.contentMinSize = NSSize(width: 560, height: 420)
        w.isReleasedWhenClosed = false
        w.setContentSize(NSSize(width: 900, height: 680))
        let main = NSApp.windows.first { $0.isVisible && $0.canBecomeMain && !isPreview($0) }
        if let f = main?.frame {
            w.setFrameOrigin(NSPoint(x: f.midX - w.frame.width / 2, y: f.midY - w.frame.height / 2))
        } else { w.center() }
        // 캡처는 저장된 크기·위치를 읽고 쓰지 않는다(실제 앱 설정을 건드리지 않게)
        if ProcessInfo.processInfo.environment["BATON_SCREENSHOT"] == nil {
            let restored = w.setFrameUsingName(Self.frameName)
            if !restored, !items.isEmpty { // 여러 창이 같은 자리에 겹치지 않게 비껴 놓는다
                w.setFrameOrigin(NSPoint(x: w.frame.minX + 26 * Double(items.count), y: w.frame.minY - 26 * Double(items.count)))
            }
            w.setFrameAutosaveName(Self.frameName) // 이미 다른 창이 쓰고 있으면 무시된다
        }
        let item = Item(room: room, state: state, window: w)
        item.onClosed = { [weak self] it in self?.items.removeAll { $0 === it } }
        w.delegate = item
        state.forceClose = { [weak w] in w?.close() }
        items.append(item)
        w.makeKeyAndOrderFront(nil)
    }

    /// 방을 나갈 때: 그 방의 창을 닫는다(저장 안 한 변경이 있으면 창 안에서 확인을 받는다)
    func close(room: RoomModel) {
        for it in items where it.room === room { it.window.performClose(nil) }
    }

    /// 다른 사람이 공유 파일을 바꿨다: 보기 모드인 창은 내용을 다시 읽는다
    func sharedChanged(room: RoomModel) {
        for it in items where it.room === room && it.state.mode == .view {
            let s = it.state
            Task { await s.refresh() }
        }
    }
}

// MARK: 화면

/// 공유 파일 미리보기 창의 내용. md 는 마크다운, html 은 스크립트·외부 리소스 없이, 이미지·PDF 는 그대로, 그 밖은 고정폭 글(바이너리는 안내만)
struct PreviewView: View {
    @Bindable var state: PreviewState

    private var folder: String { PreviewText.folder(state.path) }
    private var editing: Bool { state.mode == .edit }

    private func notice(_ text: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: "doc").font(.system(size: 28)).foregroundStyle(Theme.sub)
            Text(text).typo(.ui).foregroundStyle(Theme.sub)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            bodyView
                .id(state.version)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(state.kind == .html && !editing ? Color.clear : Theme.card))
                .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.line, lineWidth: 1))
            footer
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .overlay(alignment: .bottom) { ToastHost(model: state.toasts) }
        .environment(\.openURL, OpenURLAction { url in
            MainActor.assumeIsolated { MacActions.openURL(url) }
            return .handled
        })
        .tint(Theme.accentText)
        .sheet(item: $state.pending) { p in
            ConfirmSheet(
                title: PreviewEdit.dirtyTitle, message: PreviewEdit.dirtyMessage,
                confirmLabel: p == .close ? "저장 안 하고 닫기" : "저장 안 하고 보기", danger: true,
                safeLabel: "저장", onSafe: { if state.save() { if p == .close { state.forceClose?() } else { state.discardAndView() } } },
                onConfirm: { if p == .close { state.forceClose?() } else { state.discardAndView() } })
        }
        .task { await state.load(initial: true) }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(PreviewText.name(state.path)).typo(.heading).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.middle).help(state.path)
                if !folder.isEmpty {
                    Text(folder).typo(.caption).foregroundStyle(Theme.sub)
                        .lineLimit(1).truncationMode(.middle).help(state.path)
                }
            }
            Spacer(minLength: 8)
            if state.content != nil, state.edit != .notText {
                ModeSwitch(mode: state.mode, canEdit: state.edit == .editable, onPick: state.setMode)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            if state.edit == .tooBig {
                Text(PreviewEdit.tooBigNote).typo(.caption).foregroundStyle(Theme.sub).lineLimit(1)
            }
            Spacer(minLength: 8)
            Button("Finder에서 보기") { Task { await state.room.openShared(state.path, reveal: true) } }
                .buttonStyle(.baton(.secondary, .regular))
            Button(state.kind == .html ? "브라우저로 열기" : "기본 앱으로 열기") { Task { await state.room.openShared(state.path, reveal: false) } }
                .buttonStyle(.baton(.secondary, .regular))
            if editing {
                Button("저장") { state.save() }
                    .buttonStyle(.baton(.primary, .regular))
                    .keyboardShortcut("s", modifiers: .command)
                    .disabled(!state.dirty)
            }
        }
    }

    @ViewBuilder private var bodyView: some View {
        if editing {
            MonoTextView(text: state.draft, edit: $state.draft)
        } else {
            switch state.content {
            case nil:
                Text("불러오는 중…").typo(.ui).foregroundStyle(Theme.sub)
            case .markdown(let blocks, let cut)?:
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        MarkdownView(blocks: blocks)
                        if cut { Text(PreviewText.cutNote).typo(.caption).foregroundStyle(Theme.sub) }
                    }
                    .padding(16)
                }
            case .html(let html)?:
                if VisualPage.isOutputsHTML(state.path) { VisualHTMLView(html: html) } else { SafeHTMLView(html: html) }
            case .plain(let text, let cut)?:
                VStack(alignment: .leading, spacing: 8) {
                    MonoTextView(text: text)
                    if cut { Text(PreviewText.cutNote).typo(.caption).foregroundStyle(Theme.sub).padding(.horizontal, 16).padding(.bottom, 8) }
                }
            case .image(let img)?:
                // 칸에 맞춰 줄이고 원래 크기보다 키우지 않는다
                Image(nsImage: img).resizable().aspectRatio(contentMode: .fit)
                    .frame(maxWidth: img.size.width, maxHeight: img.size.height)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(16)
            case .pdf(let doc)?:
                PDFPreview(document: doc)
            case .unsupported?:
                notice("미리보기를 지원하지 않는 파일이에요. 기본 앱으로 열어 주세요")
            case .tooBig?:
                notice("파일이 커서 미리보기를 못 해요. 기본 앱으로 열어 주세요")
            }
        }
    }
}

/// [보기/편집] 전환(입력창의 [Claude/사람] 전환과 같은 모양). 고칠 수 없는 파일은 [편집]을 막는다
private struct ModeSwitch: View {
    let mode: PreviewState.Mode
    let canEdit: Bool
    let onPick: (PreviewState.Mode) -> Void

    var body: some View {
        HStack(spacing: 0) {
            ForEach([(PreviewState.Mode.view, "보기"), (.edit, "편집")], id: \.1) { m, label in
                let on = mode == m
                Button { onPick(m) } label: {
                    Text(label).typo(.captionStrong).foregroundStyle(on ? Theme.text : Theme.sub)
                        .padding(.horizontal, 12).frame(height: 20)
                        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(on ? Theme.segOn : .clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(m == .edit && !canEdit)
                .opacity(m == .edit && !canEdit ? 0.45 : 1)
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
        .fixedSize()
    }
}

/// 고정폭 글. 200KB 까지 글이 길 수 있어 SwiftUI Text 대신 NSTextView 로 그린다.
/// edit 를 주면 고칠 수 있다(한글 조합이 깨지지 않게 NSTextView 를 직접 쓰고, 조합 중에는 글을 다시 넣지 않는다)
struct MonoTextView: NSViewRepresentable {
    let text: String
    var edit: Binding<String>?

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.hasHorizontalScroller = false
        if let tv = scroll.documentView as? NSTextView {
            tv.isEditable = edit != nil
            tv.isSelectable = true
            tv.drawsBackground = false
            tv.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
            tv.textContainerInset = NSSize(width: 12, height: 12)
            tv.textColor = Theme.nsText
            tv.string = text
            if edit != nil {
                // 코드·문서를 고치는 칸이라 따옴표·대시·맞춤법을 마음대로 바꾸지 않는다
                tv.isRichText = false
                tv.allowsUndo = true
                tv.insertionPointColor = Theme.nsText
                tv.isAutomaticQuoteSubstitutionEnabled = false
                tv.isAutomaticDashSubstitutionEnabled = false
                tv.isAutomaticTextReplacementEnabled = false
                tv.isAutomaticSpellingCorrectionEnabled = false
                tv.delegate = context.coordinator
                DispatchQueue.main.async { tv.window?.makeFirstResponder(tv) }
            }
        }
        return scroll
    }

    func updateNSView(_ nsView: NSScrollView, context: Context) {
        context.coordinator.binding = edit
        guard let tv = nsView.documentView as? NSTextView, tv.string != text, !tv.hasMarkedText() else { return }
        tv.string = text
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
        var binding: Binding<String>?
        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? NSTextView, let b = binding, b.wrappedValue != tv.string else { return }
            b.wrappedValue = tv.string
        }
    }
}

/// HTML 미리보기. 스크립트는 실행하지 않고(allowsContentJavaScript=false), http·https 로 나가는 요청은 모두 막는다
struct SafeHTMLView: NSViewRepresentable {
    let html: String

    private static let rules = #"[{"trigger":{"url-filter":"^https?://.*"},"action":{"type":"block"}}]"#

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        let html = html
        // 차단 규칙이 준비된 뒤에 불러온다(그 전에 불러오면 외부 리소스가 새어 나갈 수 있다)
        Task { @MainActor in
            guard let list = try? await WKContentRuleListStore.default()
                .compileContentRuleList(forIdentifier: "block-network", encodedContentRuleList: Self.rules)
            else { return }
            config.userContentController.add(list)
            web.loadHTMLString(html, baseURL: nil)
        }
        return web
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    /// 글 안의 링크를 눌러도 이동하지 않는다
    final class Coordinator: NSObject, WKNavigationDelegate {
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            action.navigationType == .other ? .allow : .cancel
        }
    }
}

/// PDF 미리보기(PDFKit, 읽기 전용)
private struct PDFPreview: NSViewRepresentable {
    let document: PDFDocument
    func makeNSView(context: Context) -> PDFView {
        let v = PDFView()
        v.autoScales = true
        v.displayMode = .singlePageContinuous
        v.document = document
        return v
    }
    func updateNSView(_ v: PDFView, context: Context) { if v.document !== document { v.document = document } }
}

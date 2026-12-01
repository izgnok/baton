import AppKit

/// 방 채팅 전체의 글 고르기. 시작점·끝점은 조각(SelKey) + 글자 위치. 조각 뷰들이 붙어서 이 값으로 자기 범위를 칠한다.
/// 화면 밖으로 사라진 조각도 글은 기억해 두어 복사·인용에 넣는다
@MainActor
final class ChatSelection {
    private weak var room: RoomModel?
    private(set) var anchor: SelPoint?
    private(set) var focus: SelPoint?
    /// 드래그 중(채팅이 새 답을 따라 내려가지 않게)
    var dragging = false
    private var views: [SelKey: WeakView] = [:]
    private var texts: [SelKey: String] = [:]
    private var clickMonitor: Any?

    private struct WeakView { weak var view: PickTextView? }

    init(room: RoomModel) { self.room = room }

    private func rowIndex(_ id: String) -> Int? { room?.rowIndex[id] }

    // MARK: 조각

    /// 뷰만 기억한다(글은 고른 글이 필요할 때 읽는다)
    func register(_ v: PickTextView) {
        guard let k = v.key else { return }
        views[k] = WeakView(view: v)
    }

    /// 화면에서 사라지는 조각은 글을 남겨 둔다(화면 밖까지 고른 글에 넣으려고)
    func unregister(_ v: PickTextView) {
        guard let k = v.key, views[k]?.view === v else { return }
        texts[k] = v.plainText
        views[k] = nil
    }

    // MARK: 범위

    var isEmpty: Bool {
        guard let anchor, let focus else { return true }
        return anchor == focus
    }

    func range(of key: SelKey, length: Int) -> NSRange? {
        guard let anchor, let focus, anchor != focus else { return nil }
        let o = SelectionText.ordered(anchor, focus, rowIndex: rowIndex)
        return SelectionText.range(of: key, length: length, start: o.start, end: o.end, rowIndex: rowIndex)
    }

    /// 고른 글(조각 사이는 줄바꿈)
    var text: String {
        guard let anchor, let focus else { return "" }
        // 살아 있는 조각은 지금 글로(답이 흐르는 중일 수 있다)
        for (k, w) in views { if let v = w.view { texts[k] = v.plainText } }
        let o = SelectionText.ordered(anchor, focus, rowIndex: rowIndex)
        return SelectionText.compose(texts, start: o.start, end: o.end, rowIndex: rowIndex)
    }

    func begin(_ p: SelPoint) {
        anchor = p
        focus = p
        watchClicks()
        refresh()
    }

    func extend(_ p: SelPoint) {
        guard anchor != nil, p != focus else { return }
        focus = p
        refresh()
    }

    func clear() {
        guard anchor != nil else { return }
        anchor = nil
        focus = nil
        if let m = clickMonitor { NSEvent.removeMonitor(m); clickMonitor = nil }
        refresh()
    }

    /// [인용]·[사이드 채팅에서 질문]: 고른 글로 하고 고르기를 푼다
    func pick(_ kind: TextPick) {
        guard let room, let picked = QuoteText.selection(text) else { return }
        TextPickPanel.close()
        clear()
        switch kind {
        case .quote: room.composer.quote(picked)
        case .side: room.openSideChat(quote: picked)
        }
    }

    private func refresh() {
        for (k, w) in views {
            if let v = w.view { v.needsDisplay = true } else { views[k] = nil }
        }
    }

    /// 조각이 아닌 곳(빈 곳·버튼·입력창)을 누르면 고르기를 푼다. 메뉴 창 안은 그대로
    private func watchClicks() {
        guard clickMonitor == nil else { return }
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] e in
            MainActor.assumeIsolated {
                guard let self, let window = e.window, window.parent == nil else { return }
                var v = window.contentView?.hitTest(window.contentView?.superview?.convert(e.locationInWindow, from: nil) ?? e.locationInWindow)
                while let cur = v, !(cur is PickTextView) { v = cur.superview }
                if (v as? PickTextView)?.selection !== self { self.clear() }
            }
            return e
        }
    }
}

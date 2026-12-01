import SwiftUI
import AppKit

private struct WidthKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// 맨 아래 줄의 위쪽 y(채팅 칸 기준). 화면 높이 안이면 맨 아래를 보고 있는 것
private struct BottomKey: PreferenceKey {
    static let defaultValue: CGFloat = .infinity
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = min(value, nextValue()) }
}

/// 채팅 스크롤 따라가기 상태. 화면이 보는 값은 reading·settled 뿐이고, 나머지는 바뀌어도 화면을 다시 그리지 않는다
@Observable
private final class ChatScroll {
    /// 위로 굴려 이전 내용을 읽는 중. 이때는 새 내용이 와도 따라 내려가지 않는다.
    /// 지연 목록(LazyVStack)은 화면 밖 아래 줄도 미리 만들어 onAppear 로는 맨 아래인지 알 수 없다
    var reading = false
    /// 방에 들어온 뒤 맨 아래로 자리를 잡았다. 그 전에는 목록을 숨긴다(맨 위가 먼저 그려졌다가 맨 아래로 번쩍이지 않게)
    var settled: Bool
    /// 맨 아래로 맞추는 예약(하나만 둔다)
    @ObservationIgnored var follow: Task<Void, Never>?
    @ObservationIgnored var following = false
    @ObservationIgnored var followSerial = 0
    /// 마지막으로 코드가 scrollTo 를 부른 때(그 직후의 위치 변화는 사용자가 한 게 아니다)
    @ObservationIgnored var lastAuto = Date.distantPast
    /// 사용자가 마지막으로 휠·스크롤바를 움직인 시각(그 직후에는 다시 맞추기로 끌어당기지 않는다)
    @ObservationIgnored var lastUser = Date.distantPast
    @ObservationIgnored weak var window: NSWindow?
    /// 사용자가 위로 스크롤했다(맨 아래 줄이 충분히 벗어나면 읽는 중)
    @ObservationIgnored var scrolledUp = false
    @ObservationIgnored var bottomY: CGFloat = .infinity
    @ObservationIgnored var topVisible = false

    init(settled: Bool) { self.settled = settled }
}

/// 스크롤 칸 안에 두는 보이지 않는 뷰. 채팅 창을 알려 주고, 스크롤바 드래그 등 사용자가 위로 스크롤한 것을 알린다
private struct ScrollProbe: NSViewRepresentable {
    let onWindow: (NSWindow?) -> Void
    let onScrollUp: () -> Void

    func makeNSView(context: Context) -> ProbeView { ProbeView() }
    func updateNSView(_ v: ProbeView, context: Context) {
        v.onWindow = onWindow
        v.onScrollUp = onScrollUp
        v.attach()
    }

    final class ProbeView: NSView {
        var onWindow: ((NSWindow?) -> Void)?
        var onScrollUp: (() -> Void)?
        nonisolated(unsafe) private var observer: NSObjectProtocol?
        private var offset = 0.0
        private var height = 0.0

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindow?(window)
            attach()
        }

        func attach() {
            guard observer == nil, let sv = enclosingScrollView else { return }
            let clip = sv.contentView
            clip.postsBoundsChangedNotifications = true
            observer = NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: clip, queue: .main) { [weak self, weak sv] _ in
                MainActor.assumeIsolated { if let sv { self?.changed(sv) } }
            }
        }

        private func changed(_ sv: NSScrollView) {
            guard let doc = sv.documentView else { return }
            let b = sv.contentView.bounds
            let off = doc.isFlipped ? b.origin.y : doc.frame.height - b.height - b.origin.y
            let h = doc.frame.height
            defer { offset = off; height = h }
            if ChatFollow.scrolledUp(offset: off, previousOffset: offset, contentHeight: h, previousContentHeight: height) { onScrollUp?() }
        }

        deinit { if let o = observer { NotificationCenter.default.removeObserver(o) } }
    }
}

/// 채팅 스크롤. 새 메시지가 오면 맨 아래로 가되, 사용자가 위로 올렸으면 그대로 둔다
struct ChatView: View {
    let model: RoomModel
    @Local private var width: CGFloat = 760
    /// 채팅 칸 크기·창 안 위치(휠이 이 칸 위에서 굴렀는지 본다)
    @Local private var frame: CGRect = .zero
    @Local private var wheelMonitor: Any?
    @Local private var scroll = ChatScroll(settled: AppModel.capturing) // 캡처는 장면을 바로 찍는다

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    topRow.id("top")
                    ForEach(model.rows) { row in
                        // 줄 내용을 VStack 하나로 감싸면 긴 방(줄 1,000 넘게)에서 이벤트마다 목록 전체를 훑는 비용이 준다(원인은 미확인, 실측).
                        // .id 는 감싼 바깥에 둔다(scrollTo 대상)
                        VStack(spacing: 0) { ChatItemView(row: row, model: model) }
                            .padding(.top, isItem(row) ? row.gap : 0)
                            .id(row.id)
                    }
                    Color.clear.frame(height: 20).id("bottom")
                        .background(GeometryReader { g in Color.clear.preference(key: BottomKey.self, value: g.frame(in: .named("chat")).minY) })
                }
                .background(ScrollProbe(onWindow: { scroll.window = $0 }, onScrollUp: { userScrolledUp() }))
                .padding(.horizontal, 20)
                .environment(\.chatWidth, max(320, width - 40))
                .environment(model)
            }
            // 메시지는 위에서부터 쌓는다(defaultScrollAnchor 를 바꾸면 스크롤 도중 위치를 다시 계산해 위로 안 올라가는 일이 있었다)
            .opacity(scroll.settled ? 1 : 0)
            .coordinateSpace(name: "chat")
            .background(GeometryReader { g in
                Color.clear.preference(key: WidthKey.self, value: g.size.width)
                    .onAppear { frame = g.frame(in: .global) }
                    .onChange(of: g.frame(in: .global)) { _, f in frame = f }
            })
            .onPreferenceChange(WidthKey.self) { if $0 > 0 { width = $0 } }
            // 맨 아래 줄이 실제로 화면 안에 들어오면 다시 따라간다.
            // 맨 아래 줄이 화면 위쪽 밖이면(짐작한 높이로 내려갔다가 내용 아래 빈 곳에 섬) 다시 맨 아래로 맞춘다
            .onPreferenceChange(BottomKey.self) { y in
                scroll.bottomY = y
                if y <= frame.height + 40 {
                    if scroll.reading { scroll.reading = false }
                    scroll.scrolledUp = false
                    // 첫 페이지가 한 화면보다 짧아 맨 위 줄이 계속 보이면 이전 기록을 더 불러온다(맨 위 줄이 새로 나타날 때만으로는 부족하다)
                    if y <= frame.height, scroll.topVisible, model.loaded, model.hasMore { Task { await model.loadOlder() } }
                } else if ChatFollow.isReading(scrolledUp: scroll.scrolledUp, bottomY: y, viewportHeight: frame.height) {
                    scroll.scrolledUp = false
                    scroll.reading = true
                }
                // 글을 끌어 고르는 동안은 맞추지 않는다(끝점이 움직인다)
                if model.selection.dragging { return }
                if y < -20, !scroll.reading, !scroll.following { scrollToBottom(proxy, retry: false, delay: 30) }
                // 맨 아래를 따라가는 중인데(사용자가 올리지 않음) 진행 줄·펼친 묶음 높이가 늦게 늘어 맨 아래 여백이 화면 밖으로 밀렸으면 다시 맞춘다.
                // 새 이벤트가 한참 안 오는 동안(생각하는 중) 애매한 위치에 멈춰 있지 않게
                else if scroll.settled, y > frame.height + 2, !scroll.reading, !scroll.scrolledUp, !scroll.following, Date().timeIntervalSince(scroll.lastUser) > 0.5 {
                    scrollToBottom(proxy, retry: false, delay: 16)
                }
            }
            .onAppear {
                watchWheel()
                // 빈 방·읽기 실패처럼 맨 아래로 갈 일이 없어도 오래 숨기지 않는다
                Task { try? await Task.sleep(for: .milliseconds(600)); scroll.settled = true }
            }
            .onDisappear { if let m = wheelMonitor { NSEvent.removeMonitor(m) }; wheelMonitor = nil }
            .onChange(of: model.version) {
                guard ChatFollow.shouldFollow(stick: model.stick, atBottom: !scroll.reading), !model.selection.dragging else { return }
                // 방 열기·내가 보낸 직후만 높이가 잡힐 때까지 다시 맞춘다. 답이 흘러올 때는 한 번만
                let stick = model.stick
                if stick { scroll.reading = false }
                scrollToBottom(proxy, retry: stick)
                model.stick = false
            }
            // 위로 올려 읽기 시작하면 예약된 맨 아래 이동을 멈춘다
            .onChange(of: scroll.reading) { if scroll.reading { scroll.follow?.cancel(); scroll.following = false } }
            .onChange(of: model.olderSerial) {
                guard let id = model.olderAnchor else { return }
                Task {
                    try? await Task.sleep(for: .milliseconds(50)) // 앞에 붙은 항목의 높이가 잡힌 뒤
                    proxy.scrollTo(id, anchor: .top)
                }
            }
            // 위로 올려 읽는 중이면 맨 아래로 가는 버튼(작업 중이면 점 세 개, 올리면 ↓)
            .overlay(alignment: .bottom) {
                if scroll.reading {
                    JumpToBottomButton(working: model.hasRunningRequest) {
                        scroll.reading = false
                        scrollToBottom(proxy, retry: true)
                    }
                    .padding(.bottom, 16)
                    .transition(.opacity)
                }
            }
            .animation(.easeOut(duration: 0.15), value: scroll.reading)
            .onChange(of: model.scrollRequest) { _, req in
                guard let req else { return }
                Task {
                    try? await Task.sleep(for: .milliseconds(300)) // 방금 펼친 diff 의 높이가 잡힌 뒤
                    switch req.kind {
                    case .top:
                        proxy.scrollTo("top", anchor: .top)
                    case .codeCard:
                        if let id = model.firstCardItemID { proxy.scrollTo(id, anchor: .bottom) }
                    }
                }
            }
        }
    }

    /// 맨 위 한 줄. 보이면 이전 대화를 더 불러오고, 더 없으면 시작을 알린다(방을 열어 맨 아래로 가는 중에는 불러오지 않는다)
    private var topRow: some View {
        Group {
            if model.loadingOlder {
                Text("이전 대화 불러오는 중…")
            } else if model.loaded && !model.hasMore {
                Text("대화의 시작이에요")
            }
        }
        .typo(.caption).foregroundStyle(Theme.sub)
        .frame(maxWidth: .infinity, minHeight: 20)
        .padding(.bottom, 8)
        .onAppear {
            scroll.topVisible = true
            if !model.stick { Task { await model.loadOlder() } }
        }
        .onDisappear { scroll.topVisible = false }
    }

    /// Claude 줄은 간격을 안에서 준다(세로줄이 끊기지 않게)
    private func isItem(_ row: ChatRow) -> Bool {
        if case .item = row.kind { true } else { false }
    }

    /// 채팅 칸 위에서 휠을 위로 굴리면 읽는 중으로 본다(사이드바·오른쪽 패널의 휠은 무시)
    private func watchWheel() {
        guard wheelMonitor == nil else { return }
        wheelMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { e in
            // 미리보기 창 등 다른 창의 휠은 무시한다
            if scroll.window == nil || e.window === scroll.window, let h = e.window?.contentView?.bounds.height {
                let p = CGPoint(x: e.locationInWindow.x, y: h - e.locationInWindow.y)
                if frame.contains(p) {
                    scroll.lastUser = Date()
                    if e.scrollingDeltaY > 0 { scroll.reading = true }
                }
            }
            return e
        }
    }

    /// 사용자가 스크롤바 등으로 위로 올렸다. 맨 아래 줄이 화면 아래로 충분히 벗어나 있으면 읽는 중
    private func userScrolledUp() {
        // 코드가 방금 맨 아래로 맞춘 직후의 흔들림은 사용자가 한 게 아니다
        guard Date().timeIntervalSince(scroll.lastAuto) > 0.15 else { return }
        scroll.lastUser = Date()
        scroll.scrolledUp = true
        if ChatFollow.isReading(scrolledUp: true, bottomY: scroll.bottomY, viewportHeight: frame.height) {
            scroll.scrolledUp = false
            scroll.reading = true
        }
    }

    /// 지연 목록은 아직 안 만든 줄의 높이를 짐작으로 두므로, 내려간 뒤 실제 높이가 잡힐 때마다 다시 맞춘다(retry).
    /// 목표는 마지막 줄(맨 아래 여백 줄은 짐작 위치가 내용 밖일 수 있다). 예약은 하나만 두고 새로 부르면 앞 것을 취소한다
    private func scrollToBottom(_ proxy: ScrollViewProxy, retry: Bool, delay: Int = 50) {
        scroll.follow?.cancel()
        scroll.followSerial += 1
        let serial = scroll.followSerial
        scroll.following = true
        scroll.follow = Task {
            defer { if scroll.followSerial == serial { scroll.following = false } }
            // 아직 숨겨 둔 첫 자리 잡기는 바로(다음 프레임) 맞추고, 한 프레임 더 기다려 높이가 잡힌 뒤 보인다
            let first = scroll.settled ? delay : 16
            for ms in retry ? [first, 150, 300] : [first] {
                try? await Task.sleep(for: .milliseconds(ms))
                guard !Task.isCancelled, !scroll.reading else { scroll.settled = true; return }
                scroll.lastAuto = Date()
                if let last = model.rows.last?.id { proxy.scrollTo(last, anchor: .bottom) } else { proxy.scrollTo("bottom", anchor: .bottom) }
                // 마지막 줄 아래 여백까지 보이게(마지막 줄만 맞추면 화면 끝에 걸친다). 여백 줄은 마지막 줄 바로 뒤라 위치 짐작이 틀리지 않는다
                proxy.scrollTo("bottom", anchor: .bottom)
                if !scroll.settled {
                    try? await Task.sleep(for: .milliseconds(32))
                    if let last = model.rows.last?.id { proxy.scrollTo(last, anchor: .bottom) }
                    scroll.settled = true
                }
            }
        }
    }
}

/// 채팅 아래 가운데 동그란 버튼. 작업 중이면 움직이는 점 세 개, 마우스를 올리거나 작업 중이 아니면 ↓
private struct JumpToBottomButton: View {
    let working: Bool
    let action: () -> Void
    @Local private var hover = false

    var body: some View {
        Button(action: action) {
            Group {
                if working && !hover {
                    PulseDots(size: 4, spacing: 3)
                } else {
                    Image(systemName: "arrow.down").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                }
            }
            .frame(width: 34, height: 34)
            .background(Circle().fill(Theme.card))
            .overlay(Circle().strokeBorder(Theme.line, lineWidth: 1))
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help("맨 아래로")
        .accessibilityLabel("맨 아래로")
    }
}

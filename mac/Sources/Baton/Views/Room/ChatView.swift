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

/// 채팅 스크롤. 새 메시지가 오면 맨 아래로 가되, 사용자가 위로 올렸으면 그대로 둔다
struct ChatView: View {
    let model: RoomModel
    @Local private var width: CGFloat = 760
    /// 채팅 칸 크기·창 안 위치(휠이 이 칸 위에서 굴렀는지 본다)
    @Local private var frame: CGRect = .zero
    /// 위로 굴려 이전 내용을 읽는 중. 이때는 새 내용이 와도 따라 내려가지 않는다.
    /// 지연 목록(LazyVStack)은 화면 밖 아래 줄도 미리 만들어 onAppear 로는 맨 아래인지 알 수 없다
    @Local private var reading = false
    @Local private var wheelMonitor: Any?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    topRow.id("top")
                    ForEach(model.rows) { row in
                        ChatItemView(row: row, model: model)
                            .padding(.top, isItem(row) ? row.gap : 0)
                            .id(row.id)
                    }
                    Color.clear.frame(height: 20).id("bottom")
                        .background(GeometryReader { g in Color.clear.preference(key: BottomKey.self, value: g.frame(in: .named("chat")).minY) })
                }
                .padding(.horizontal, 20)
                // 짧은 대화도 위에서부터 쌓이게 내용 높이를 칸 높이 이상으로(아래 기준점이어도 위가 비지 않는다)
                .frame(minHeight: frame.height, alignment: .top)
                .environment(\.chatWidth, max(320, width - 40))
                .environment(model)
            }
            // 맨 아래에 있을 때는 아래 기준: 지연 목록이 짐작한 높이와 실제 높이가 달라도 맨 아래에 붙어 있다(빈 화면 방지).
            // 위로 올려 읽는 중에는 위 기준이라 새 내용이 와도 보던 곳이 밀리지 않는다
            .defaultScrollAnchor(reading ? .top : .bottom)
            .coordinateSpace(name: "chat")
            .background(GeometryReader { g in
                Color.clear.preference(key: WidthKey.self, value: g.size.width)
                    .onAppear { frame = g.frame(in: .global) }
                    .onChange(of: g.frame(in: .global)) { _, f in frame = f }
            })
            .onPreferenceChange(WidthKey.self) { if $0 > 0 { width = $0 } }
            // 맨 아래 줄이 실제로 화면 안에 들어오면 다시 따라간다
            .onPreferenceChange(BottomKey.self) { y in if y <= frame.height + 40 { reading = false } }
            .onAppear { watchWheel() }
            .onDisappear { if let m = wheelMonitor { NSEvent.removeMonitor(m) }; wheelMonitor = nil }
            .onChange(of: model.version) {
                guard ChatFollow.shouldFollow(stick: model.stick, atBottom: !reading) else { return }
                scrollToBottom(proxy)
                model.stick = false
            }
            .onChange(of: model.olderSerial) {
                guard let id = model.olderAnchor else { return }
                Task {
                    try? await Task.sleep(for: .milliseconds(50)) // 앞에 붙은 항목의 높이가 잡힌 뒤
                    proxy.scrollTo(id, anchor: .top)
                }
            }
            // 위로 올려 읽는 중이면 맨 아래로 가는 버튼(작업 중이면 점 세 개, 올리면 ↓)
            .overlay(alignment: .bottom) {
                if reading {
                    JumpToBottomButton(working: model.hasRunningRequest) {
                        reading = false
                        scrollToBottom(proxy)
                    }
                    .padding(.bottom, 16)
                    .transition(.opacity)
                }
            }
            .animation(.easeOut(duration: 0.15), value: reading)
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
        .onAppear { if !model.stick { Task { await model.loadOlder() } } }
    }

    /// Claude 줄은 간격을 안에서 준다(세로줄이 끊기지 않게)
    private func isItem(_ row: ChatRow) -> Bool {
        if case .item = row.kind { true } else { false }
    }

    /// 채팅 칸 위에서 휠을 위로 굴리면 읽는 중으로 본다(사이드바·오른쪽 패널의 휠은 무시)
    private func watchWheel() {
        guard wheelMonitor == nil else { return }
        wheelMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { e in
            if e.scrollingDeltaY > 0, let h = e.window?.contentView?.bounds.height {
                let p = CGPoint(x: e.locationInWindow.x, y: h - e.locationInWindow.y)
                if frame.contains(p) { reading = true }
            }
            return e
        }
    }

    /// 지연 목록은 아직 안 만든 줄의 높이를 짐작으로 두므로, 내려간 뒤 실제 높이가 잡힐 때마다 다시 맞춘다.
    /// 목표는 마지막 줄(맨 아래 여백 줄은 짐작 위치가 내용 밖일 수 있다)
    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        Task {
            for ms in [50, 150, 300] {
                try? await Task.sleep(for: .milliseconds(ms))
                if let last = model.rows.last?.id { proxy.scrollTo(last, anchor: .bottom) } else { proxy.scrollTo("bottom", anchor: .bottom) }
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
                    TimelineView(.periodic(from: .now, by: 0.4)) { ctx in
                        let on = Int(ctx.date.timeIntervalSinceReferenceDate / 0.4) % 3
                        HStack(spacing: 3) {
                            ForEach(0..<3, id: \.self) { i in
                                Circle().fill(Theme.accent).frame(width: 4, height: 4).opacity(i == on ? 1 : 0.35)
                            }
                        }
                    }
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

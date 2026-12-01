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

/// 고르기 메뉴 창(테두리 없는 작은 창, 본 창의 자식). 바깥 누르기·ESC·사용자 스크롤·창 비활성에 닫는다
@MainActor
enum TextPickPanel {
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
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.line, lineWidth: 1))
    }
}

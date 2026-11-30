import SwiftUI

@main
struct BatonApp: App {
    @Local private var app = AppModel()

    init() {
        _ = Fonts.ready
        if ProcessInfo.processInfo.environment["BATON_SCREENSHOT"] == nil { MacActions.removeOldAppLink() }
    }

    var body: some Scene {
        WindowGroup("Baton") {
            ContentView(app: app)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1100, height: 728)
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .sidebar) {
                Button("사이드바 보기·숨기기") { app.sidebarOpen.toggle() }.keyboardShortcut("\\", modifiers: .command)
            }
        }

        Settings { SettingsView(app: app) }
    }
}

struct ContentView: View {
    let app: AppModel

    var body: some View {
        VStack(spacing: 0) {
            Banners(app: app)
            switch app.screen {
            case .starting: Color.clear
            case .needNode: NeedNodeView(app: app)
            case .login(let url): LoginView(app: app, serverUrl: url).id(url)
            case .rooms, .room: split
            }
        }
        .frame(minWidth: 960, minHeight: 640)
        .background(Theme.bg, ignoresSafeAreaEdges: .all)
        .ignoresSafeArea(.container, edges: .top) // 제목 막대를 숨긴 창이라 내용이 맨 위부터
        .background(alignment: .top) { WindowDragArea().frame(height: 52) } // 신호등 줄·머리줄의 빈 곳을 잡고 창을 옮긴다
        .overlay(alignment: .bottom) { ToastView(text: app.toastText) }
        .animation(.easeOut(duration: 0.2), value: app.toastText)
        .environment(app)
        .onAppear { app.windowReady() }
        .task { await app.start() }
    }

    /// 사이드바 + 오른쪽(방을 골랐으면 방 화면, 아니면 홈). 사이드바는 방을 오가도 그대로 둔다
    private var split: some View {
        HStack(spacing: 0) {
            if app.sidebarOpen {
                Sidebar(app: app).frame(width: 260)
                Rectangle().fill(Theme.line).frame(width: 1)
            }
            switch app.screen {
            case .room(let id, let tab, let preview): RoomView(app: app, id: id, tab: tab, preview: preview).id("\(id)/\(tab)/\(preview ?? "")")
            default: HomeView(app: app)
            }
        }
    }
}

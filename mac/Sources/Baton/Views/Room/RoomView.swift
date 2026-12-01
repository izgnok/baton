import SwiftUI

/// 방 화면: 머리줄 · 채팅 · 입력창 · 오른쪽 패널 자리
struct RoomView: View {
    let app: AppModel
    @Local private var model: RoomModel
    @Local private var forkOpen = false
    /// 방을 열자마자 미리보기 창으로 띄울 파일(캡처가 쓴다)
    private let initialPreview: String?

    static let tabs = [("repos", "레포"), ("shared", "공유 파일"), ("members", "참여자")]

    /// 떠 있는 방에 탭만 다른 화면으로 바뀐 경우(캡처)에 나타날 때 적용할 탭
    private let tabOnAppear: String?

    init(app: AppModel, id: Int, tab: String, preview: String? = nil) {
        self.app = app
        initialPreview = preview
        tabOnAppear = app.isShowing(id) ? tab : nil
        _model = State(initialValue: app.roomModel(id, tab: tab))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: 1)
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    ChatView(model: model)
                    Composer(model: model)
                }
                Rectangle().fill(Theme.line).frame(width: 1)
                panel.frame(width: 300)
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            MainActor.assumeIsolated { MacActions.openURL(url) }
            return .handled
        })
        .tint(Theme.accentText)
        .sheet(isPresented: $forkOpen) {
            FormSheet(
                title: "이 대화로 새 방 만들기", submitLabel: "새 방 만들기",
                fields: [.init(id: "name", label: "새 방 이름", value: PanelText.forkDefaultName(model.roomName, existing: Array(app.roomNames.values)))],
                onSubmit: { v in
                    let room = try await model.req("forkRoom", ["name": .string(v["name"] ?? "")], toast: false)
                    app.toast("새 방을 만들었어요")
                    if let id = room["id"]?.int { app.openRoom(id) }
                })
        }
        .onAppear {
            model.shownViews += 1
            app.currentRoom = model
            if let t = tabOnAppear, model.tab != t { model.tab = t }
        }
        .task {
            await model.start()
            if let p = initialPreview { model.openPreview(p) }
        }
        .onDisappear {
            // 같은 방을 다른 탭으로 다시 열면 새 화면이 먼저 나타난 뒤 옛 화면이 사라진다(같은 모델) — 남은 화면이 없을 때만 비운다
            model.shownViews -= 1
            if model.shownViews == 0, app.currentRoom === model { app.currentRoom = nil }
            PreviewWindows.shared.close(room: model) // 방을 나가면 그 방의 미리보기 창도 닫는다
        }
        .onChange(of: app.connected) { old, new in
            if new && !old { Task { await model.load() } } // 연결이 돌아오면 다시 읽는다
        }
    }

    // MARK: 머리줄

    private var header: some View {
        // 좁을 때(최소 창 960)는 사용량 막대를 빼 방 이름 자리를 지킨다. 홈에서는 늘 보인다
        ViewThatFits(in: .horizontal) {
            headerRow(showUsage: true)
            headerRow(showUsage: false)
        }
        .padding(.leading, app.sidebarOpen ? 16 : 76) // 사이드바를 닫으면 왼쪽 위 신호등 버튼 자리를 비운다
        .padding(.trailing, 16)
        .frame(height: 52)
    }

    private func headerRow(showUsage: Bool) -> some View {
        HStack(spacing: 12) {
            SidebarToggle(app: app)
            // 방 이름은 최소 120 을 보장(고르는 쪽이 이 폭을 기준으로 맞는 줄을 정한다)
            Text(model.roomName).typo(.roomTitle).foregroundStyle(Theme.text)
                .lineLimit(1).truncationMode(.tail).help(model.roomName)
                .frame(minWidth: 120, idealWidth: 120, maxWidth: .infinity, alignment: .leading)
            Spacer(minLength: 8)
            // 컨텍스트·사용량 막대는 폭 172, 간격 16으로 한 묶음
            HStack(spacing: 16) {
                contextBar
                if showUsage { UsageBars(usage: app.usage, compact: true, onRefresh: { await app.refreshUsage() }) }
            }
            moreMenu
        }
    }

    @ViewBuilder private var contextBar: some View {
        Group {
            if let c = model.context {
                let window = Format.contextWindow(c.model)
                let fraction = Double(c.tokens) / Double(window)
                VStack(alignment: .leading, spacing: 4) {
                    Text(Format.contextLabel(tokens: c.tokens, model: c.model)).typo(.caption).foregroundStyle(Theme.text).lineLimit(1)
                    UsageBars.Bar(fraction: fraction, warn: fraction >= 0.8)
                }
                .help("/compact로 줄일 수 있어요")
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.contextEmptyText).typo(.caption).foregroundStyle(Theme.sub).lineLimit(1)
                    UsageBars.Bar(fraction: 0, warn: false)
                }
            }
        }
        .frame(width: 172, alignment: .leading)
    }

    private var moreMenu: some View {
        Menu {
            Button("이 대화로 새 방 만들기") { forkOpen = true }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.sub)
                .frame(width: 24, height: 24).contentShape(Rectangle())
        }
        // borderlessButton 은 직접 그린 모양(크기·색)을 무시해 점 하나처럼 보인다 → 버튼 스타일로 그대로 그린다
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .frame(width: 24, height: 24)
        .help("더 보기")
        .accessibilityLabel("더 보기")
    }

    // MARK: 오른쪽 패널

    private var panel: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                ForEach(Self.tabs + (model.side != nil ? [("side", "사이드 채팅")] : []), id: \.0) { key, label in
                    let on = model.tab == key
                    HStack(spacing: 0) {
                        Button { model.tab = key } label: {
                            // 굵기는 늘 같게 두고 색·밑줄로만 고른 탭을 나타낸다(탭이 움직이지 않게)
                            Text(key == "members" ? PanelText.peopleTabText(model.memberCount) : label).typo(.uiStrong).foregroundStyle(on ? Theme.text : Theme.sub)
                                .padding(.horizontal, 12).frame(height: 43)
                                .overlay(alignment: .bottom) { Rectangle().fill(on ? Theme.primary : .clear).frame(height: 2) }
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(on ? .isSelected : [])
                        if key == "side" {
                            IconButton(icon: "xmark", label: "사이드 채팅 닫기", help: "닫기", iconSize: 10) { model.closeSidePanel() }
                                .padding(.leading, -10)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Rectangle().fill(Theme.line).frame(height: 1)
            switch model.tab {
            case "side" where model.side != nil: SideChatPanel(model: model, side: model.side!)
            case "repos": ReposPanel(model: model)
            case "shared": SharedPanel(model: model)
            default: MembersPanel(model: model)
            }
            BackgroundPanel(model: model)
        }
        .background(Theme.panel)
    }
}

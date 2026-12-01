import SwiftUI

/// 내가 멤버가 아닌 공개 방(초대 코드 없이 참가)
struct PublicRoomItem: Identifiable, Equatable {
    let id: Int
    let name: String
    let memberCount: Int

    init?(_ j: JSON) {
        guard let id = j["id"]?.int else { return nil }
        self.id = id
        name = j["name"]?.string ?? ""
        memberCount = j["memberCount"]?.int ?? 0
    }
}

/// [Claude 로그인] 진행 상태. 화면(HomeView)은 방을 오가면 다시 만들어지므로 @Local 이 아니라 여기에 둬서 이어 보이게 한다
/// (코어가 5분 안에 끝내고 `LOGIN_TIMEOUT` 으로 알린다. [취소] 는 claudeLoginCancel)
@MainActor @Observable
final class ClaudeLoginRun {
    static let shared = ClaudeLoginRun()
    private(set) var busy = false
    private var cancelled = false

    func start(_ app: AppModel) {
        guard !busy else { return } // 이미 떠 있으면 하나 더 띄우지 않는다
        busy = true
        cancelled = false
        Task {
            do {
                // 코어가 5분 뒤 끝내지만 옛 코어 대비로 앱도 330초에 기다리기를 그만둔다
                _ = try await app.call("claudeLogin", timeout: .seconds(330), toast: false)
            } catch where !cancelled {
                switch error as? CoreError {
                case .remote("LOGIN_TIMEOUT")?, .timeout?: app.toast("로그인 시간이 지났어요(5분). 다시 눌러 주세요")
                default: app.toast(AppModel.message(error))
                }
            } catch {}
            busy = false
            await app.refreshClaude()
        }
    }

    func cancel(_ app: AppModel) {
        guard busy else { return }
        cancelled = true
        Task { _ = try? await app.call("claudeLoginCancel", toast: false) }
    }
}

/// 방을 고르지 않았을 때 사이드바 오른쪽에 보이는 홈: Claude 사용량 · 참가할 수 있는 방 · 업데이트 확인 · 로그아웃
struct HomeView: View {
    let app: AppModel
    @Local private var publicRooms: [PublicRoomItem] = []
    @Local private var joining: Int?
    @Local private var joinCodeOpen = false
    private var login: ClaudeLoginRun { .shared }
    @Local private var checking = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                SidebarToggle(app: app)
                Spacer()
                if app.serverHost.state == .running {
                    Text("서버 실행 중").typo(.caption).foregroundStyle(Theme.successText).padding(.trailing, 6)
                }
                Button(checking ? "확인 중…" : "업데이트 확인") {
                    checking = true
                    Task {
                        await app.checkUpdate()
                        checking = false
                    }
                }
                .buttonStyle(.text)
                .disabled(checking)
                Button("로그아웃") { Task { await app.logout() } }.buttonStyle(.text)
            }
            .padding(.leading, app.sidebarOpen ? 16 : 76) // 사이드바를 닫으면 왼쪽 위 신호등 버튼 자리를 비운다
            .padding(.trailing, 20)
            .frame(height: 52)

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("홈").typo(.title).foregroundStyle(Theme.text).padding(.top, 8).padding(.bottom, 16)
                    if let c = app.claude { claudeCard(c).padding(.bottom, 24) }
                    publicList
                }
                .frame(maxWidth: 520)
                .padding(.horizontal, 24)
                .frame(maxWidth: .infinity)
            }
        }
        .task(id: app.roomsStamp) { load() }
        .task { if app.roomList == nil { app.reloadRooms() } }
        .task { await app.refreshClaude() }
    }

    // MARK: Claude 카드

    @ViewBuilder
    private func claudeCard(_ c: ClaudeStatus) -> some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                if c.loggedIn {
                    // 계정·요금제는 화면 이름으로(RL2)
                    Text(["Claude", c.orgName, c.subscriptionType.map(Self.planName)].compactMap { $0 }.joined(separator: " · "))
                        .typo(.heading).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                    if let email = c.email {
                        Text(email).typo(.ui).foregroundStyle(Theme.sub).lineLimit(1).truncationMode(.middle)
                    }
                    UsageBars(usage: app.usage, onRefresh: { await app.refreshUsage() }).padding(.top, 8)
                } else {
                    Text("Claude 로그인이 필요해요").typo(.heading).foregroundStyle(Theme.text)
                    Text("사람끼리 채팅만 할 수 있어요").typo(.ui).foregroundStyle(Theme.sub)
                }
            }
            Spacer(minLength: 0)
            if !c.loggedIn {
                HStack(spacing: 8) {
                    if login.busy { Button("취소") { login.cancel(app) }.buttonStyle(.text) }
                    Button(login.busy ? "로그인 중…" : "Claude 로그인") { login.start(app) }
                        .buttonStyle(.baton(.primary, .small))
                        .disabled(login.busy)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(Theme.accentSoft)
    }

    static func planName(_ t: String) -> String {
        switch t.lowercased() {
        case "team": "Team"
        case "pro": "Pro"
        case "max": "Max"
        case "enterprise": "Enterprise"
        case "free": "Free"
        default: t.prefix(1).uppercased() + t.dropFirst()
        }
    }

    // MARK: 참가할 수 있는 방

    private var publicList: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("참가할 수 있는 방").typo(.heading).foregroundStyle(Theme.text)
                Spacer(minLength: 8)
                Button("초대 코드로 참가") { joinCodeOpen = true }.buttonStyle(.baton(.secondary, .small))
            }
            if publicRooms.isEmpty {
                Text("초대 코드 없이 들어갈 수 있는 공개 방이 없어요").typo(.ui).foregroundStyle(Theme.sub)
            }
            ForEach(publicRooms) { r in
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(r.name).typo(.heading).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail).help(r.name)
                        Text(PanelText.memberCountText(r.memberCount)).typo(.caption).foregroundStyle(Theme.sub)
                    }
                    Spacer(minLength: 8)
                    Button("참가") { Task { await join(r) } }
                        .buttonStyle(.baton(.onCard, .small))
                        .disabled(joining != nil)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()
            }
        }
        .sheet(isPresented: $joinCodeOpen) {
            FormSheet(
                title: "초대 코드를 입력해 주세요", submitLabel: "참가하기",
                fields: [.init(id: "code", label: "초대 코드", placeholder: "ABC123")],
                errors: ["NOT_FOUND": "초대 코드를 찾을 수 없어요"],
                onSubmit: { v in
                    let room = try await app.call("joinRoom", .object(["inviteCode": .string(v["code"] ?? "")]), toast: false)
                    app.toast("방에 참가했어요")
                    app.reloadRooms()
                    if let id = room["id"]?.int { app.openRoom(id) }
                })
        }
    }

    private func join(_ r: PublicRoomItem) async {
        joining = r.id
        defer { joining = nil }
        do {
            let room = try await app.call("joinPublicRoom", .object(["roomId": .number(Double(r.id))]), toast: false)
            app.toast("방에 참가했어요")
            if let id = room["id"]?.int { app.openRoom(id) }
        } catch {
            // 그 사이 비공개로 바뀌었거나 사라진 방이면 목록을 다시 읽는다
            if case .remote(let code)? = error as? CoreError, code == "FORBIDDEN" || code == "NOT_FOUND" {
                app.toast("이 방은 이제 참가할 수 없어요")
            } else {
                app.toast(AppModel.message(error))
            }
            app.reloadRooms()
        }
    }

    /// AppModel 이 읽어 둔 방 목록에서 공개 방을 옮긴다
    private func load() {
        if let j = app.roomList { publicRooms = (j["publicRooms"]?.array ?? []).compactMap(PublicRoomItem.init) }
    }
}

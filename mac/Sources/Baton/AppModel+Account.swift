import Foundation

extension AppModel {
    /// 사용량 새로고침 버튼: 1분 제한 없이 바로 다시 읽는다(실패하면 토스트)
    func refreshUsage() async {
        if let u = try? await call("refreshUsage", timeout: .seconds(60), toast: false) { usage = UsageState(u) }
        else { toast("사용량을 읽지 못했어요. 잠시 뒤 다시 해 주세요") }
    }

    // MARK: 로그인·로그아웃·화면

    /// 코어가 직접 로그인한 경우(캡처)처럼 앱이 사용자 정보를 모를 때 채운다
    func ensureUser() async {
        guard user == nil, let cfg = try? await call("getConfig", toast: false) else { return }
        user = cfg["user"].flatMap { if case .object = $0 { $0 } else { nil } }
    }

    func authenticate(signup: Bool, serverUrl: String, email: String, password: String, name: String) async throws {
        var args: [String: JSON] = ["serverUrl": .string(serverUrl), "email": .string(email), "password": .string(password)]
        if signup { args["name"] = .string(name) }
        user = try await call(signup ? "signup" : "login", .object(args), toast: false)
        loginNotice = nil
        screen = .rooms
        reloadRooms()
    }

    func logout() async { await signOut(notice: nil) }

    /// notice 가 있으면 서버가 끊은 것(로그인 화면에 안내하고 실패 토스트는 띄우지 않는다)
    func forceLogout(notice: String) async { await signOut(notice: notice) }

    private func signOut(notice: String?) async {
        _ = try? await call("logout", toast: notice == nil)
        user = nil
        claude = nil
        loginNotice = notice
        clearRooms()
        let cfg = try? await call("getConfig", toast: false)
        screen = .login(serverUrl: cfg?["serverUrl"]?.string ?? "http://localhost:4310")
    }

    func refreshClaude() async {
        if let j = try? await call("claudeStatus", toast: false) { claude = ClaudeStatus(j) }
        else { claude = ClaudeStatus(.object(["loggedIn": .bool(false)])) }
        claudeLoaded = true
    }

    func checkUpdate() async {
        guard let j = try? await call("checkUpdate") else { return }
        update = UpdateState(j)
        if !update.available { toast("최신 버전이에요") }
    }

    /// 업데이트 적용. 실패 문구는 call 이 토스트로 알린다
    func applyUpdate() async {
        updating = true
        defer { updating = false }
        _ = try? await call("applyUpdate", timeout: nil)
    }
}

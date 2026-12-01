import AppKit
import Foundation

extension AppModel {
    /// 창이 뜬 뒤 불린다(캡처 모드는 창 크기를 맞춘다)
    func windowReady() { capture?.prepareWindow() }

    // MARK: 코어 시작·재시작

    func start() async {
        guard !started else { return }
        started = true
        let found = await Task.detached { (NodeLocator.findNode(), NodeLocator.loginPATH()) }.value
        guard let node = found.0 else {
            screen = .needNode
            return
        }
        nodePath = node
        loginPath = found.1
        startCore()
    }

    /// 안내 화면의 [다시 확인]
    func retryNode() {
        started = false
        screen = .starting
        Task { await start() }
    }

    private func startCore() {
        guard let node = nodePath else { return }
        guard let source = Self.sourceRoot, FileManager.default.fileExists(atPath: "\(source)/app/main/core.js") else {
            coreMessage = "앱 소스 폴더를 찾지 못했어요"
            coreDown = true
            return
        }
        var env: [String: String] = [:]
        if let p = loginPath { env["PATH"] = p }
        for key in ["BATON_HOME", "BATON_SCREENSHOT"] {
            if let v = ProcessInfo.processInfo.environment[key] { env[key] = v }
        }
        // 이 앱을 빌드한 커밋. 서버 관리 프로그램이 소스를 먼저 받아 둬도 다시 빌드가 필요한지 코어가 안다
        if let commit = Bundle.main.object(forInfoDictionaryKey: "BatonCommit") as? String, commit != "unknown" {
            env["BATON_APP_COMMIT"] = commit
        }
        let c = CoreClient(CoreLaunch(
            executable: URL(fileURLWithPath: node),
            arguments: ["\(source)/app/main/core.js"],
            environment: env,
            logURL: Self.homeDir.appendingPathComponent("core.log")))
        c.onExit = { [weak self] status in
            Task { @MainActor in self?.coreExited(c, status) }
        }
        do { try c.start() } catch {
            coreMessage = "코어를 시작하지 못했어요"
            coreDown = true
            return
        }
        client = c
        coreDown = false
        coreMessage = nil
        Task { for await e in c.events { handle(e) } }
        Task { await bootstrap() }
    }

    private func coreExited(_ c: CoreClient, _ status: Int32) {
        guard c === client, !stopping else { return }
        client = nil
        connected = false
        if restart.shouldRestart(at: Date()) {
            Task {
                try? await Task.sleep(for: .milliseconds(500))
                startCore()
            }
        } else {
            coreMessage = nil
            coreDown = true
        }
    }

    func shutdown() {
        stopping = true
        client?.stop()
        serverHost.stop(wait: true)
    }

    /// 코어가 뜬 뒤 처음 읽을 것: 사용량·업데이트(기다리지 않음)와 로그인 상태
    private func bootstrap() async {
        Task {
            if let u = try? await call("getUsage", toast: false) { usage = UsageState(u) }
        }
        Task {
            if let u = try? await call("checkUpdate", toast: false) { update = UpdateState(u) }
        }
        guard let cfg = try? await call("getConfig", toast: false) else { return }
        user = cfg["user"].flatMap { if case .object = $0 { $0 } else { nil } }
        connected = true
        hostServerOn = cfg["hostServer"]?.bool ?? false
        if hostServerOn && !hostAutoStarted {
            hostAutoStarted = true
            startServer()
        }
        // 캡처 모드는 장면이 화면을 정한다
        guard capture == nil else { return }
        if cfg["loggedIn"]?.bool == true { screen = .rooms; reloadRooms() }
        else { screen = .login(serverUrl: cfg["serverUrl"]?.string ?? "http://localhost:4310") }
    }

    // MARK: 코어 호출

    /// 코어 기능 호출. 실패하면 오류 코드를 문구로 바꿔 토스트로 알리고(toast: false 면 알리지 않음) 다시 던진다
    @discardableResult
    func call(_ name: String, _ args: JSON = .object([:]), timeout: Duration? = .seconds(120), toast showToast: Bool = true) async throws -> JSON {
        guard let client else { throw CoreError.notRunning }
        do {
            return try await client.call(name, args, timeout: timeout)
        } catch {
            if showToast { toast(Self.message(error)) }
            throw error
        }
    }

    static func message(_ error: Error) -> String {
        switch error as? CoreError {
        case .remote(let code): Format.errorText(code)
        case .timeout: "응답이 없어요. 잠시 뒤 다시 해 주세요"
        default: "앱 코어와 연결이 끊겨 있어요"
        }
    }

    func toast(_ text: String) { toasts.show(text) }

    // MARK: 알림

    private func handle(_ e: CoreEvent) {
        let p = e.payload
        switch e.name {
        case "rooms:event":
            let type = p["type"]?.string
            let roomId = p["roomId"]?.int ?? p["state"]?["room"]?["id"]?.int ?? p["message"]?["roomId"]?.int
            if let roomId {
                // 열린 방에는 바로 넘긴다. 개수 변화(onChange)로 넘기면 꺼낼 때마다 0 으로 돌아가 1→0→1 이 같은 값으로 보여
                // 알림(예: 실행 끝남)이 다음 알림이 올 때까지 묶여 있었다
                if let room = currentRoom, room.roomId == roomId { room.ingest([e]) }
                else if let room = roomModels.first(where: { $0.roomId == roomId }) { room.ingest([e]) } // 기억한 방도 계속 맞춰 둔다
            }
            if let roomId { trackApproval(type: type, roomId: roomId, p) }
            if type == "room.state" {
                // 이름은 바로 맞추고, 목록(마지막 활동 순서)은 묶어서 한 번 다시 읽는다
                if let id = p["state"]?["room"]?["id"]?.int, let name = p["state"]?["room"]?["name"]?.string, roomNames[id] != name { roomNames[id] = name }
                reloadRooms()
            } else if type == "room.delete" || type == "rooms.changed" || type == "places.changed" {
                if type == "room.delete", let roomId, currentRoom?.roomId != roomId { forgetRoom(roomId) }
                reloadRooms()
            } else if type == "local.worktreesKept" {
                let kept = (p["kept"]?.array ?? []).map { PanelText.Kept(name: $0["name"]?.string ?? "", reason: $0["reason"]?.string ?? "") }
                toast(PanelText.keptWorktreesNote(kept))
            }
        case "side:event", "side:done":
            // 지금 사이드 채팅의 것만(새로 연 뒤 늦게 온 앞 사이드 채팅 알림은 버린다)
            guard let rid = p["roomId"]?.int, let s = sideChats[rid], s.sideId == p["sideId"]?.string else { break }
            if e.name == "side:event" { s.ingest(p["event"] ?? .null) } else { s.finish(ok: p["ok"]?.bool == true, error: p["error"]?.string) }
        case "approval:ask":
            guard let r = ApprovalRequest(p) else { break }
            if r.isQuestion {
                questions.append(r)
                // 다른 방을 보고 있으면 알린다(카드는 그 방 채팅 안에 있다)
                if currentRoom?.roomId != r.roomId { toast("‘\(r.roomId.flatMap { roomNames[$0] } ?? "방")’에서 Claude가 질문했어요") }
            } else {
                approvals.append(r)
                approvalPresenter.sync(self)
            }
            if let rid = r.roomId, roomNames[rid] == nil { reloadRooms() }
        case "approval:close":
            let rid = p["requestId"]?.int
            approvals.removeAll { $0.requestId == rid }
            questions.removeAll { $0.requestId == rid }
            approvalPresenter.sync(self)
        case "conn:status":
            connected = p["connected"]?.bool ?? true
            if p["reason"]?.string == "UNAUTHENTICATED" {
                connected = true
                Task { await forceLogout(notice: Format.errorText("UNAUTHENTICATED")) }
            }
        case "usage":
            usage = UsageState(p)
        case "update":
            update = UpdateState(p)
        case "claude:update":
            // Claude Code 자동 업데이트 결과
            if p["updated"]?.bool == true {
                let v = p["after"]?.string ?? ""
                toast(p["reason"]?.string == "outdated" ? "Claude Code를 \(v)으로 업데이트했어요. 다시 보내 주세요" : "Claude Code를 \(v)으로 업데이트했어요")
            } else if p["reason"]?.string == "outdated" {
                toast(p["ok"]?.bool == true ? "Claude Code가 이미 최신이에요. 다시 보내 주세요" : "Claude Code를 업데이트하지 못했어요. 터미널에서 claude update 를 실행해 주세요")
            }
        case "relaunch":
            MacActions.relaunch()
        case "capture:shot":
            capture?.shot(p)
        case "capture:done":
            capture?.done(ok: p["ok"]?.bool ?? false)
        default:
            break
        }
    }
}

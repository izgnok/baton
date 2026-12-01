import Foundation

extension AppModel {
    /// 설정 스위치. 저장하고 서버를 켜거나 끈다
    func setHostServer(_ on: Bool) {
        hostServerOn = on
        Task { _ = try? await call("setHostServer", .object(["on": .bool(on)])) }
        if on { startServer() } else { serverHost.stop() }
    }

    func startServer() {
        guard capture == nil else { return } // 캡처 모드에서는 서버를 띄우지 않는다
        guard let node = nodePath else { toast("서버를 켜려면 Node.js가 필요해요"); return }
        guard let source = Self.sourceRoot, FileManager.default.fileExists(atPath: "\(source)/server/src/supervisor.js") else {
            toast("서버 소스 폴더를 찾지 못했어요")
            return
        }
        serverHost.start(node: node, source: URL(fileURLWithPath: source), loginPath: loginPath)
    }
}

import AppKit

/// 맥 기능: 폴더 고르기·열기·링크·다시 실행
@MainActor
enum MacActions {
    static func pickFolder() -> String? {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        p.allowsMultipleSelection = false
        p.canCreateDirectories = true
        return p.runModal() == .OK ? p.url?.path : nil
    }

    /// 첨부할 파일 고르기(여러 개)
    static func pickFiles() -> [URL] {
        let p = NSOpenPanel()
        p.canChooseDirectories = false
        p.canChooseFiles = true
        p.allowsMultipleSelection = true
        return p.runModal() == .OK ? p.urls : []
    }

    static func open(_ path: String) {
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    static func reveal(_ path: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    /// http(s) 만 연다
    static func openURL(_ url: URL) {
        guard let s = url.scheme?.lowercased(), s == "http" || s == "https" else { return }
        NSWorkspace.shared.open(url)
    }

    /// 옛 이름 앱(Claude Rooms.app) 자리에 업데이트가 둔 링크를 지운다. 실제 폴더(아직 옛 앱)면 건드리지 않는다
    static func removeOldAppLink() {
        let old = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/Claude Rooms.app")
        guard (try? FileManager.default.destinationOfSymbolicLink(atPath: old.path)) != nil else { return }
        try? FileManager.default.removeItem(at: old)
    }

    /// 1초 뒤 같은 번들을 새로 띄우고 지금 인스턴스는 끝낸다(번들이 그 사이 교체돼도 새 것이 뜬다)
    static func relaunch() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "sleep 1; /usr/bin/open -n \"$0\"", Bundle.main.bundleURL.path]
        try? p.run()
        NSApp.terminate(nil)
    }
}

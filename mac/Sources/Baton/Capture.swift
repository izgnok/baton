import AppKit
import Foundation
import WebKit

/// 화면 캡처 모드(BATON_SCREENSHOT=<폴더>). 코어가 보내는 `capture:shot` 장면을 그리고 PNG 로 저장한다.
@MainActor
final class CaptureDriver {
    private let dir: URL
    private unowned let app: AppModel
    private var last: (view: String, opts: JSON, dark: Bool)?
    private var failed = false
    private let size = NSSize(width: 1100, height: 728)

    init(dir: URL, app: AppModel) {
        self.dir = dir
        self.app = app
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    func shot(_ p: JSON) {
        Task { await run(p) }
    }

    func done(ok: Bool) {
        app.shutdown()
        exit(ok && !failed ? 0 : 1)
    }

    private func run(_ p: JSON) async {
        let name = p["name"]?.string ?? "shot"
        let view = p["view"]?.string ?? "login"
        let opts = p["opts"] ?? .object([:])
        let dark = p["dark"]?.bool ?? false
        let ui = p["ui"] ?? .object([:])

        NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        // 앞 장면과 화면·옵션·다크가 같으면 다시 열지 않고 ui 만 적용한다
        if let l = last, l.view == view, l.opts == opts, l.dark == dark {
            // 같은 화면에 ui 만 바뀜
        } else {
            await show(view, opts)
        }
        last = (view, opts, dark)
        await applyUI(ui)
        try? await Task.sleep(for: .milliseconds(500))
        do { try await snapshot(to: dir.appendingPathComponent("\(name).png")) }
        catch {
            failed = true
            FileHandle.standardError.write(Data("캡처 실패(\(name)): \(error)\n".utf8))
        }
        _ = try? await app.call("captureAck", .object(["name": .string(name)]), toast: false)
    }

    private func show(_ view: String, _ opts: JSON) async {
        switch view {
        case "login":
            app.screen = .login(serverUrl: opts["serverUrl"]?.string ?? "http://localhost:4310")
        case "rooms":
            await app.ensureUser()
            app.roomsLoaded = false
            app.claudeLoaded = false
            app.reloadRooms() // 사이드바가 이미 떠 있으면 다시 읽게 한다
            app.screen = .rooms
            for _ in 0..<50 where !(app.roomsLoaded && app.claudeLoaded) { try? await Task.sleep(for: .milliseconds(100)) }
        case "room":
            await app.ensureUser()
            PickTextView.closeAnyMenu()
            app.currentRoom?.selection.clear()
            if opts["tab"]?.string != "side" { app.sideChats = [:] } // 사이드 채팅 장면 뒤 다른 장면에 탭이 남지 않게
            app.screen = .room(id: opts["roomId"]?.int ?? 0, tab: opts["tab"]?.string ?? "repos", preview: opts["preview"]?.string)
            // 방 화면이 만들어져 불러오기를 마칠 때까지(최대 5초), 그 뒤 1.2초(미리보기는 +0.8초) 더 기다린다
            try? await Task.sleep(for: .milliseconds(100))
            for _ in 0..<50 where !(app.currentRoom?.loaded ?? false) { try? await Task.sleep(for: .milliseconds(100)) }
            try? await Task.sleep(for: .milliseconds(1200 + (opts["preview"] != nil ? 800 : 0)))
        default:
            break
        }
    }

    /// 장면의 ui: codeDiffOpen(diff 펼침·접힘), scrollTo('top'·'codeCard'), composer(입력창 글), pastedImage(붙여넣은 이미지 첨부 켜기·끄기)
    private func applyUI(_ ui: JSON) async {
        guard let room = app.currentRoom else { return }
        if let open = ui["codeDiffOpen"]?.bool {
            room.setAllDiffs(open: open)
            try? await Task.sleep(for: .milliseconds(100))
        }
        if let text = ui["composer"]?.string {
            room.composer.setText(text)
            try? await Task.sleep(for: .milliseconds(700)) // 레포 파일 검색(200ms 디바운스)
        }
        if let on = ui["pastedImage"]?.bool {
            for a in room.composer.attachments { room.composer.removeAttachment(a.id) }
            if on, let png = Self.samplePNG() { room.composer.addImage(png) }
        }
        if ui["sideChat"]?.bool == true {
            room.openSideChat(quote: "원인은 heartbeat 응답의 running 값이 false 로 오는 경우입니다.\n서버가 30초 넘게 연결을 못 받으면 그 실행을 실패 처리합니다.")
            room.side?.capturePreset()
            try? await Task.sleep(for: .milliseconds(300))
        }
        if ui["pickMenu"]?.bool == true {
            // 화면에 보이는 조각 중 위쪽 하나의 중간부터 아래쪽 하나의 중간까지 골라 메뉴를 띄운다(줄을 넘는 고르기)
            let views = Self.views(PickTextView.self, in: NSApp.windows.first(where: { $0.isVisible && $0.sheetParent == nil && !($0 is NSPanel) })?.contentView ?? NSView())
                .filter { !$0.visibleRect.isEmpty && $0.key != nil && ($0.string as NSString).length > 8 }
            if let sel = views.first?.selection, let ordered = Optional(views.sorted { SelectionText.less($0.key!, $1.key!, rowIndex: { room.rowIndex[$0] }) }),
               ordered.count >= 3, let a = ordered.dropLast().dropLast().last, let b = ordered.last {
                sel.begin(SelPoint(a.key!, 4))
                sel.extend(SelPoint(b.key!, 6))
                b.showMenu()
                try? await Task.sleep(for: .milliseconds(300))
            }
        }
        for c in ui["check"]?.array?.compactMap(\.string) ?? [] { await check(c, room) }
        switch ui["scrollTo"]?.string {
        case "codeCard": room.scroll(.codeCard)
        case "top": room.scroll(.top)
        default: break
        }
    }

    /// 자동 확인: 결과를 stderr 에 `CHECK 이름 PASS|FAIL 내용` 한 줄로 남긴다(캡처 로그에서 본다)
    private func check(_ name: String, _ room: RoomModel) async {
        func report(_ ok: Bool, _ detail: String) {
            FileHandle.standardError.write(Data("CHECK \(name) \(ok ? "PASS" : "FAIL") \(detail)\n".utf8))
        }
        let clock = ContinuousClock()
        func ms(_ d: Duration) -> Int { Int(d / .milliseconds(1)) }
        switch name {
        case "tab":
            // 화면 값(장면의 탭)과 다른 탭에서 토스트·⌘\(사이드바 접기·펴기)로 상위 화면이 다시 그려져도 탭이 그대로인지.
            // 실제 앱은 화면 값이 늘 [레포]라, 다른 탭을 보고 있으면 되돌림이 보인다
            room.tab = "shared"
            try? await Task.sleep(for: .milliseconds(300))
            app.toast("복사했어요")
            try? await Task.sleep(for: .milliseconds(400))
            let afterToast = room.tab
            app.sidebarOpen.toggle()
            try? await Task.sleep(for: .milliseconds(300))
            app.sidebarOpen.toggle()
            try? await Task.sleep(for: .milliseconds(400))
            report(afterToast == "shared" && room.tab == "shared", "토스트 뒤=\(afterToast) 사이드바 뒤=\(room.tab) stick=\(room.stick)")
        case "attach":
            // 6000×4000 사진 첨부: 메인이 멈춘 최대 간격과 미리보기가 생기기까지
            guard let png = Self.bigPNG(width: 6000, height: 4000) else { return report(false, "이미지 못 만듦") }
            var maxGap: Duration = .zero
            var last = clock.now
            let ticker = Task { @MainActor in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(5))
                    let now = clock.now
                    maxGap = max(maxGap, now - last)
                    last = now
                }
            }
            let t0 = clock.now
            room.composer.addImage(png)
            let call = clock.now - t0
            var thumb: Duration?
            for _ in 0..<400 {
                if room.composer.attachments.last?.thumb != nil { thumb = clock.now - t0; break }
                try? await Task.sleep(for: .milliseconds(10))
            }
            try? await Task.sleep(for: .milliseconds(100)) // 미리보기를 그린 뒤까지
            ticker.cancel()
            await ticker.value
            for a in room.composer.attachments { room.composer.removeAttachment(a.id) }
            report(thumb != nil && maxGap < .milliseconds(100), "추가 호출 \(ms(call))ms · 미리보기 \(thumb.map { "\(ms($0))ms" } ?? "안 생김") · 메인 최대 멈춤 \(ms(maxGap))ms · 원본 \(png.count / 1024)KB")
        case "mention":
            // @ 를 치자마자 멤버 후보가 뜨는지(공유 목록을 기다리지 않음)
            room.composer.setText("")
            let t0 = clock.now
            room.composer.setText("@")
            var first: Duration?
            for _ in 0..<200 {
                if !room.composer.items.isEmpty { first = clock.now - t0; break }
                try? await Task.sleep(for: .milliseconds(5))
            }
            let names = room.composer.items.prefix(4).map { "\($0.source):\($0.name)" }.joined(separator: ",")
            report(first != nil && first! < .milliseconds(100), "첫 후보 \(first.map { "\(ms($0))ms" } ?? "없음") · \(names)")
            room.composer.setText("")
        case "draft":
            // 입력칸에 쓰다 만 글이 홈에 갔다 돌아와도(입력칸이 새로 만들어져도) 남는지
            func field() -> NSTextView? {
                func find(_ v: NSView) -> NSTextView? {
                    if let t = v as? NSTextView, t.accessibilityLabel() == "메시지 입력" { return t }
                    for s in v.subviews { if let t = find(s) { return t } }
                    return nil
                }
                return NSApp.windows.lazy.compactMap { $0.contentView.flatMap(find) }.first
            }
            let (id, tab) = (room.roomId, room.tab)
            func reopen() async {
                app.screen = .rooms
                try? await Task.sleep(for: .milliseconds(500))
                app.screen = .room(id: id, tab: tab, preview: nil)
                try? await Task.sleep(for: .milliseconds(700))
            }
            // 앞 장면이 글을 채운 적 없는 새 방 모델에서 시작한다(실제 앱에서 처음 쓰는 방)
            app.roomModels.removeAll { $0.roomId == id }
            await reopen()
            guard let tv = field() else { return report(false, "입력칸 못 찾음") }
            tv.insertText("쓰다 만 글", replacementRange: NSRange(location: NSNotFound, length: 0))
            try? await Task.sleep(for: .milliseconds(200))
            await reopen()
            let back = field()?.string
            report(back == "쓰다 만 글", "돌아온 입력칸=\(back.map { "\"\($0)\"" } ?? "없음")")
            app.currentRoom?.composer.setText("")
        default:
            report(false, "모르는 확인")
        }
    }

    /// 단색이 아닌 큰 PNG(압축이 너무 잘 되지 않게 띠를 그린다)
    private static func bigPNG(width: Int, height: Int) -> Data? {
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: 4,
                                         hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        for i in 0..<40 {
            NSColor(calibratedHue: CGFloat(i) / 40, saturation: 0.5, brightness: 0.9, alpha: 1).setFill()
            NSRect(x: 0, y: CGFloat(i) * CGFloat(height) / 40, width: CGFloat(width), height: CGFloat(height) / 40).fill()
        }
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }

    /// 붙여넣은 화면 캡처처럼 보이는 가짜 이미지(창 모양 띠 두 개)
    private static func samplePNG() -> Data? {
        let img = NSImage(size: NSSize(width: 320, height: 200), flipped: false) { r in
            NSColor(calibratedRed: 0.93, green: 0.92, blue: 0.88, alpha: 1).setFill(); r.fill()
            NSColor(calibratedRed: 0.18, green: 0.44, blue: 0.37, alpha: 1).setFill(); NSRect(x: 0, y: 170, width: 320, height: 30).fill()
            NSColor.white.setFill(); NSRect(x: 24, y: 40, width: 272, height: 100).fill()
            return true
        }
        guard let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    /// 창 내용을 PNG 로 저장한다. 맥 기본 시트와 미리보기 창은 별도 창이라 창 내용에 안 찍히므로 각각 따로 그려 제자리에 얹는다
    private func snapshot(to url: URL) async throws {
        let previews = PreviewWindows.shared
        guard let window = NSApp.windows.first(where: { $0.contentView != nil && $0.isVisible && $0.sheetParent == nil && !($0 is NSPanel) && !previews.isPreview($0) }),
              let view = window.contentView else { throw CocoaError(.fileNoSuchFile) }
        let main = try await render(view)
        var overlays: [NSWindow] = []
        if let sheet = window.attachedSheet { overlays.append(sheet) }
        overlays += NSApp.windows.filter { $0.isVisible && $0 is NSPanel && $0.parent === window } // 답 글 고르기 메뉴
        overlays += previews.windows.filter(\.isVisible)
        for w in overlays {
            guard let sv = w.contentView else { continue }
            let rep = try await render(sv)
            let origin = Self.offset(of: sv, in: view, sheetFrame: window.convertFromScreen(w.frame))
            Self.draw(into: main) {
                let r = NSRect(origin: origin, size: sv.bounds.size)
                NSBezierPath(roundedRect: r, xRadius: 10, yRadius: 10).addClip()
                rep.draw(in: r)
                NSColor.separatorColor.setStroke()
                let border = NSBezierPath(roundedRect: r.insetBy(dx: 0.5, dy: 0.5), xRadius: 10, yRadius: 10)
                border.lineWidth = 1
                border.stroke()
            }
        }
        guard let png = main.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
        try png.write(to: url)
    }

    /// 시트 내용 영역의 왼쪽 아래 모서리가 창 내용 영역 안에서 놓이는 곳(왼쪽 아래 기준)
    private static func offset(of sheetContent: NSView, in main: NSView, sheetFrame: NSRect) -> NSPoint {
        let mainRect = main.convert(main.bounds, to: nil)
        let contentInSheet = sheetContent.convert(sheetContent.bounds, to: nil)
        return NSPoint(x: sheetFrame.minX + contentInSheet.minX - mainRect.minX, y: sheetFrame.minY + contentInSheet.minY - mainRect.minY)
    }

    /// 뷰를 1배율 비트맵으로 그린다. WKWebView 는 cacheDisplay 에 안 찍히므로 takeSnapshot 으로 얹는다
    private func render(_ view: NSView) async throws -> NSBitmapImageRep {
        view.layoutSubtreeIfNeeded()
        // 답 안 시각화 카드처럼 웹뷰는 규칙 준비·불러오기·높이 맞춤이 늦게 끝난다 → 있으면 잠깐 기다린다
        if !Self.webViews(in: view).isEmpty {
            try? await Task.sleep(for: .milliseconds(1500))
            view.layoutSubtreeIfNeeded()
        }
        let b = view.bounds
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(b.width), pixelsHigh: Int(b.height), bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { throw CocoaError(.fileWriteUnknown) }
        rep.size = b.size
        view.cacheDisplay(in: b, to: rep)
        let viewRect = view.convert(b, to: nil)
        for web in Self.webViews(in: view) {
            let img = try await web.takeSnapshot(configuration: WKSnapshotConfiguration())
            let r = web.convert(web.bounds, to: nil)
            // 스크롤 칸에 가려진 부분은 그리지 않는다(채팅 카드가 머리줄 위로 삐져나오지 않게)
            let visible = web.convert(web.visibleRect, to: nil)
            guard !visible.isEmpty else { continue }
            Self.draw(into: rep) {
                NSBezierPath(rect: visible.offsetBy(dx: -viewRect.minX, dy: -viewRect.minY)).addClip()
                img.draw(in: NSRect(x: r.minX - viewRect.minX, y: r.minY - viewRect.minY, width: r.width, height: r.height))
            }
        }
        return rep
    }

    private static func views<T: NSView>(_ type: T.Type, in view: NSView) -> [T] {
        ((view as? T).map { [$0] } ?? []) + view.subviews.flatMap { views(type, in: $0) }
    }

    private static func webViews(in view: NSView) -> [WKWebView] {
        (view as? WKWebView).map { [$0] } ?? view.subviews.flatMap { webViews(in: $0) }
    }

    private static func draw(into rep: NSBitmapImageRep, _ body: () -> Void) {
        guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx
        body()
        NSGraphicsContext.restoreGraphicsState()
    }

    /// 캡처 창 크기를 1100×728(콘텐츠)로 맞춘다
    func prepareWindow() {
        guard let w = NSApp.windows.first(where: { $0.contentView != nil }) else { return }
        w.setContentSize(size)
        w.center()
    }
}

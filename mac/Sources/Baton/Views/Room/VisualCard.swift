import SwiftUI
import AppKit
import WebKit

/// 답 안 `@outputs/…` 한 줄을 그리는 카드(이미지·HTML·SVG). 공유 폴더 사본이 바뀌면 다시 읽는다
struct VisualCard: View {
    let room: RoomModel
    let path: String
    let kind: VisualKind

    private enum Phase { case loading, failed, tooBig, image(NSImage), html(String) }
    @Local private var phase = Phase.loading
    /// 마지막으로 그린 파일 내용의 표시(크기·해시). 같은 내용이면 다시 그리지 않는다
    @Local private var shownKey: String?
    @Local private var height: CGFloat = 200

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text((path as NSString).lastPathComponent).typo(.caption).foregroundStyle(Theme.sub).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 8)
                Button("크게 보기") { room.openPreview(path) }.buttonStyle(.text)
                Button("Finder에서 보기") { Task { await room.openShared(path, reveal: true) } }.buttonStyle(.text)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            Rectangle().fill(Theme.line).frame(height: 1)
            content
        }
        .boxed()
        .task(id: room.sharedVersion) { await load() }
    }

    @ViewBuilder private var content: some View {
        switch phase {
        case .loading:
            Text("불러오는 중…").typo(.ui).foregroundStyle(Theme.sub).padding(12)
        case .failed:
            HStack(spacing: 8) {
                Text("파일을 불러오지 못했어요").typo(.ui).foregroundStyle(Theme.dangerText)
                Button("다시 시도") { phase = .loading; Task { await load() } }.buttonStyle(TextButtonStyle(color: Theme.accentText))
            }
            .padding(12)
        case .tooBig:
            Text("파일이 커서 미리보기를 못 해요").typo(.ui).foregroundStyle(Theme.sub).padding(12)
        case .image(let img):
            Image(nsImage: img).resizable().aspectRatio(contentMode: .fit)
                .frame(maxWidth: img.size.width, maxHeight: min(480, img.size.height))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
        case .html(let html):
            VisualHTMLView(html: html) { height = min(480, max(120, $0)) }.frame(height: height)
        }
    }

    /// 실패·없음이면 이미 그린 것은 그대로 두고(아직 못 그렸으면 실패 문구) 다음 sharedVersion 때 다시 읽는다.
    /// ponytail: 같은 파일이어도 내용은 다시 받는다(받기 전에 알려면 코어 readShared 나 RoomModel.shared 가 해시·크기를 줘야 한다)
    private func load() async {
        guard let j = try? await room.req("readShared", ["path": .string(path)], toast: false) else {
            if case .loading = phase { phase = .failed }
            return
        }
        if j["tooBig"]?.bool == true { phase = .tooBig; return }
        guard let d = j["base64"]?.string.flatMap({ Data(base64Encoded: $0) }) else {
            if case .loading = phase { phase = .failed }
            return
        }
        let key = "\(d.count):\(d.hashValue)"
        if key == shownKey { return } // 같은 내용이면 그림·웹뷰를 다시 만들지 않는다
        shownKey = key
        switch kind {
        case .image: if let img = NSImage(data: d) { phase = .image(img) }
        case .html: phase = .html(VisualPage.html(path: path, data: d))
        }
    }
}

/// `outputs/` 의 html·htm·svg 를 웹뷰 문서로 만드는 규칙(카드·미리보기 창 공용)
enum VisualPage {
    static func isOutputsHTML(_ path: String) -> Bool {
        path.hasPrefix("outputs/") && ["html", "htm", "svg"].contains((path as NSString).pathExtension.lowercased())
    }

    static func html(path: String, data: Data) -> String {
        let s = String(decoding: data, as: UTF8.self)
        return (path as NSString).pathExtension.lowercased() == "svg" ? "<!doctype html><body style=\"margin:0\">\(s)</body>" : s
    }
}

/// 시각화 HTML 웹뷰. 스크립트는 허용하되 CDN 3곳 말고는 http(s) 를 모두 막고, 링크 이동·새 창·저장소·앱과 잇는 다리는 없다
struct VisualHTMLView: NSViewRepresentable {
    let html: String
    var onHeight: (CGFloat) -> Void = { _ in }

    // WebKit 규칙 정규식은 | 를 못 써서 허용 호스트마다 한 줄씩
    private static let rules = "[" + (
        [#"{"trigger":{"url-filter":"^https?://.*"},"action":{"type":"block"}}"#]
        + [#"cdnjs\\.cloudflare\\.com"#, #"cdn\\.jsdelivr\\.net"#, #"unpkg\\.com"#].map {
            #"{"trigger":{"url-filter":"^https://"# + $0 + #"/"},"action":{"type":"ignore-previous-rules"}}"#
        }
    ).joined(separator: ",") + "]"

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.websiteDataStore = .nonPersistent()
        let web = PassWheelWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground") // 흰 바탕을 깔지 않는다(어둡게 모드에서 카드 바탕이 비치게)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        let c = context.coordinator
        c.web = web
        c.onHeight = onHeight
        c.html = html
        // 차단 규칙이 준비된 뒤에 불러온다(그 전에 불러오면 외부 리소스가 새어 나갈 수 있다)
        Task { @MainActor in
            guard let list = try? await WKContentRuleListStore.default()
                .compileContentRuleList(forIdentifier: "visual-cdn-only", encodedContentRuleList: Self.rules)
            else { return }
            config.userContentController.add(list)
            c.ready = true
            c.load()
        }
        return web
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {
        let c = context.coordinator
        c.onHeight = onHeight
        guard c.html != html else { return }
        c.html = html
        c.load()
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        weak var web: PassWheelWebView?
        var onHeight: (CGFloat) -> Void = { _ in }
        var html = ""
        var ready = false

        func load() {
            guard ready else { return }
            web?.loadHTMLString(html, baseURL: nil)
        }

        /// 본문 문서는 처음 불러온 것(about:blank)만. 스크립트가 location 으로 다른 주소로 옮기는 것도 막는다
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if action.targetFrame?.isMainFrame != false { return action.request.url?.absoluteString == "about:blank" ? .allow : .cancel }
            return action.navigationType == .other ? .allow : .cancel
        }

        /// 새 창·팝업은 열지 않는다
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            measure()
            // 차트 라이브러리가 늦게 그리는 경우를 한 번 더 잰다
            Task { try? await Task.sleep(for: .milliseconds(800)); measure() }
        }

        private func measure() {
            // documentElement.scrollHeight 는 웹뷰 자기 높이보다 작아지지 않아 본문 높이를 잰다
            web?.evaluateJavaScript("(()=>{const b=document.body,s=getComputedStyle(b);return Math.ceil(b.getBoundingClientRect().height+parseFloat(s.marginTop)+parseFloat(s.marginBottom))})()") { [weak self] v, _ in
                guard let h = (v as? NSNumber)?.doubleValue, h > 0 else { return }
                Task { @MainActor in
                    self?.web?.passWheel = h <= 480 // 카드에 다 들어가면 안에서 굴릴 게 없으니 채팅이 굴러가게
                    self?.onHeight(CGFloat(h))
                }
            }
        }
    }
}

/// 안에서 굴릴 게 없으면 휠을 바깥(채팅 스크롤)으로 넘기는 웹뷰
final class PassWheelWebView: WKWebView {
    var passWheel = false
    override func scrollWheel(with event: NSEvent) {
        if passWheel { nextResponder?.scrollWheel(with: event) } else { super.scrollWheel(with: event) }
    }
}

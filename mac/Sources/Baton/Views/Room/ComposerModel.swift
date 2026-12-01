import AppKit
import ImageIO
import Observation

/// 입력창 상태: 글·보낼 대상·자동완성. 글의 진짜 주인은 입력칸(NSTextView)이고,
/// 모델이 글을 바꿀 때(고르기·보낸 뒤 비우기·캡처)만 pushSerial 을 올려 입력칸이 갈아 끼운다.
/// 보내기 전에 입력창 위에 칩으로 보이는 첨부 하나
struct Attachment: Identifiable, Equatable {
    enum Source: Equatable { case file(URL), image(Data) }
    let id = UUID()
    let name: String
    let source: Source
    /// 공유 폴더에 올려 둔 경로(`inputs/a.png`). 올린 뒤 보내기가 실패해 다시 보낼 때 또 올리지 않는다
    var uploaded: String?
    /// 이미지 첨부인지(이미지 데이터이거나 이미지 확장자). 미리보기를 만들지 못하면 false 로 돌아가 파일 칩으로 보인다
    var isImage: Bool
    /// 이미지면 칩 대신 보일 미리보기. 만들어지기 전엔 nil(자리표시를 보인다) — 긴 변 320px 로 백그라운드에서 만들어 채운다
    var thumb: NSImage?

    init(name: String, source: Source) {
        self.name = name
        self.source = source
        switch source {
        case .image: isImage = true
        case .file(let u): isImage = Self.imageExts.contains(u.pathExtension.lowercased())
        }
    }

    private static let imageExts: Set<String> = ["png", "jpg", "jpeg", "gif", "heic", "heif", "webp", "tiff", "tif", "bmp"]

    /// 긴 변 320px 로 줄인 미리보기(EXIF 회전 반영). 원본 전체를 디코딩하지 않는다. 못 읽으면 nil
    nonisolated static func makeThumbnail(_ source: Source) -> NSImage? {
        let src: CGImageSource?
        switch source {
        case .image(let d): src = CGImageSourceCreateWithData(d as CFData, nil)
        case .file(let u): src = CGImageSourceCreateWithURL(u as CFURL, nil)
        }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: 320,
        ]
        guard let src, let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    }
}

@MainActor @Observable
final class ComposerModel {
    enum Mode: String { case claude, human }

    static let efforts = ["low", "medium", "high", "xhigh", "max"]

    /// 방이 사라져도(나가기·삭제·기억에서 밀림) 안전하게 — 보내기 Task 는 시작할 때 강하게 잡는다
    @ObservationIgnored private weak var room: RoomModel?
    @ObservationIgnored private let roomId: Int
    @ObservationIgnored private unowned let app: AppModel

    private(set) var text = ""
    private(set) var caret = 0
    /// 입력칸 높이(글에 맞춰 입력칸이 잰다, 36~160). SwiftUI 가 이 값으로 칸 높이를 다시 잡는다
    var fieldHeight: CGFloat = 36
    /// 밖에서 글을 바꿨을 때 올라간다
    private(set) var pushSerial = 0
    /// 입력칸에 포커스를 돌려줄 때 올라간다
    private(set) var focusSerial = 0
    var focused = false
    private(set) var mode: Mode
    private(set) var items: [Complete.Suggestion] = []
    var selected = 0
    /// 로그인 안내는 글이 아니라 상태로 둔다 → 로그인이 되면 저절로 사라진다
    @ObservationIgnored private var needLogin = false
    var note: String? { needLogin && app.claude?.loggedIn != true ? "Claude 로그인이 필요해요. 홈에서 로그인해 주세요" : nil }
    private(set) var sending = false
    /// 첨부 파일을 공유 폴더에 올리는 동안(큰 파일은 오래 걸린다)
    private(set) var uploading = false
    private(set) var attachments: [Attachment] = []
    /// 파일을 끌어 입력창 위로 가져온 동안
    var dropTargeted = false

    @ObservationIgnored private var trigger: Complete.Trigger?
    @ObservationIgnored private var seq = 0
    @ObservationIgnored private var skillsTask: Task<[Complete.Skill], Never>?
    @ObservationIgnored private var sharedPaths: [String]?
    /// 지금 @ 후보의 세 갈래. 늦게 도착한 갈래가 먼저 온 갈래를 지우지 않게 합쳐 보인다
    @ObservationIgnored private var mention: (members: [Complete.Suggestion], shared: [Complete.Suggestion], repo: [Complete.Suggestion]) = ([], [], [])
    /// 진행 중인 공유 목록 요청. 글자마다 겹쳐 나가지 않게 하나를 같이 기다린다
    @ObservationIgnored private var sharedTask: Task<[String]?, Never>?
    @ObservationIgnored private var repoTask: Task<Void, Never>?
    /// 마지막으로 찾은 레포 파일 검색어와 결과. 캐럿만 옮겨 같은 검색어로 다시 불릴 때 코어를 다시 부르지 않는다(@ 입력이 끝나면 비운다)
    @ObservationIgnored private var repoQuery: String?
    @ObservationIgnored private var repoFiles: [Complete.Suggestion] = []
    /// 보내기를 취소하면 올라간다. 돌아온 Task 는 자기 번호가 아니면 아무것도 하지 않는다
    @ObservationIgnored private var sendGen = 0
    /// 입력칸이 한글 조합 중이면 확정하고 입력기 상태를 비운다(입력칸이 채운다)
    @ObservationIgnored var finishComposition: (() -> Void)?

    init(room: RoomModel, app: AppModel) {
        self.room = room
        self.roomId = room.roomId
        self.app = app
        // 캡처는 실제 앱 설정을 읽지도 쓰지도 않는다
        mode = !AppModel.capturing && UserDefaults.standard.string(forKey: "rooms.mode.\(room.roomId)") == "human" ? .human : .claude
    }

    var isOpen: Bool { !items.isEmpty }

    /// 입력칸 안내 글(점검표 4장)
    var placeholder: String {
        mode == .claude ? "Claude에게 보내기 (/ 명령, @ 파일)" : "사람끼리 대화 (Claude는 못 봐요)"
    }

    /// 이 방 기준 코어 호출(RoomModel.req 와 같게 roomId 를 붙인다. 방이 사라져도 쓸 수 있게 room 을 거치지 않는다). 실패는 알리지 않는다
    private func req(_ name: String, _ extra: [String: JSON] = [:]) async throws -> JSON {
        var a = extra
        a["roomId"] = .number(Double(roomId))
        return try await app.call(name, .object(a), toast: false)
    }

    // MARK: 첨부

    /// 파일을 첨부 목록에 넣는다. 폴더·2GB 넘는 파일은 토스트로 알리고 그 파일만 뺀다
    func addFiles(_ urls: [URL]) {
        for url in urls {
            let v = try? url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            if v?.isDirectory == true { app.toast(Format.errorText("NOT_A_FILE")); continue }
            if (v?.fileSize ?? 0) > Complete.maxAttachBytes { app.toast(Complete.tooLargeText); continue }
            add(Attachment(name: url.lastPathComponent, source: .file(url)))
        }
        focusSerial += 1
    }

    /// 클립보드 이미지(png)를 첨부 목록에 넣는다. 이름은 올릴 때 정해진다
    func addImage(_ png: Data) {
        guard png.count <= Complete.maxAttachBytes else { return app.toast(Complete.tooLargeText) }
        add(Attachment(name: "붙여넣은 이미지", source: .image(png)))
    }

    /// 목록에 넣고, 이미지면 미리보기를 뒤에서 만들어 채운다(메인에서 원본을 디코딩하면 큰 사진에서 멈춘다)
    private func add(_ a: Attachment) {
        attachments.append(a)
        guard a.isImage else { return }
        let id = a.id, source = a.source
        Task {
            let t = await Task.detached(priority: .userInitiated) { Attachment.makeThumbnail(source) }.value
            guard let i = attachments.firstIndex(where: { $0.id == id }) else { return }
            if let t { attachments[i].thumb = t } else { attachments[i].isImage = false }
        }
    }

    func removeAttachment(_ id: Attachment.ID) { attachments.removeAll { $0.id == id } }

    func pickFiles() { addFiles(MacActions.pickFiles()) }

    /// 아직 안 올린 첨부를 공유 폴더에 올리고 경로를 적어 둔다. 실패하면 false(코어가 토스트로 알린다)
    private func upload(_ list: [Attachment], room: RoomModel) async -> Bool {
        let pending = list.filter { $0.uploaded == nil }
        guard !pending.isEmpty else { return true }
        let files: [JSON] = pending.map {
            switch $0.source {
            case .file(let url): .object(["path": .string(url.path)])
            case .image(let data): .object(["base64": .string(data.base64EncodedString())])
            }
        }
        uploading = true
        guard let r = try? await room.req("attachFiles", ["files": .array(files)], timeout: .seconds(3600)),
              let paths = r["paths"]?.array?.compactMap(\.string), paths.count == pending.count else { return false }
        for (a, path) in zip(pending, paths) {
            if let i = attachments.firstIndex(where: { $0.id == a.id }) { attachments[i].uploaded = path }
        }
        return true
    }

    // MARK: 대상·모델

    func setMode(_ next: Mode) {
        mode = next
        if !AppModel.capturing { UserDefaults.standard.set(next.rawValue, forKey: "rooms.mode.\(roomId)") }
        focusSerial += 1
    }

    // MARK: 글 바뀜

    /// 입력칸에서 글·캐럿이 바뀌었다(UTF-16 위치)
    func edited(text newText: String, caret newCaret: Int) {
        if newText == text && newCaret == caret { return }
        if newText != text { needLogin = false }
        text = newText
        caret = newCaret
        update()
    }

    /// 밖에서 글을 정한다(캡처). 캐럿은 끝
    func setText(_ value: String) {
        text = value
        caret = value.utf16.count
        pushSerial += 1
        needLogin = false
        update()
    }

    /// 고른 답 글을 입력창 끝에 `>` 인용으로 넣는다. [사람] 모드면 [Claude] 로 바꾸고 포커스를 준다. 보내지는 않는다
    func quote(_ selected: String) {
        setText(QuoteText.insert(selected, into: text).text)
        if mode == .human { setMode(.claude) } else { focusSerial += 1 }
    }

    func invalidateShared() { sharedPaths = nil; sharedTask = nil }

    func blurred() {
        Task {
            try? await Task.sleep(for: .milliseconds(150)) // 목록을 눌러 고르는 동안은 닫지 않는다
            if !focused { close() }
        }
    }

    // MARK: 자동완성

    func close() {
        items = []
        trigger = nil
        seq += 1
        repoTask?.cancel()
        repoQuery = nil
    }

    private func update() {
        guard let t = Complete.detectTrigger(text, caret: caret) else { return close() }
        trigger = t
        seq += 1
        let mine = seq
        selected = 0
        repoTask?.cancel()
        switch t.kind {
        case .slash:
            repoQuery = nil
            Task {
                let skills = await loadSkills()
                guard mine == seq else { return }
                show(Complete.slashSuggestions(skills: skills, query: t.query))
            }
        case .mention:
            // 멤버는 바로, 공유 파일은 목록이 도착하면 합치고, 레포 파일은 입력을 멈춘 뒤 찾아 합친다
            let sameRepoQuery = t.query == repoQuery
            mention = (Complete.memberSuggestions(names: room?.memberNames ?? [], query: t.query), [], sameRepoQuery ? repoFiles : [])
            showMention()
            Task {
                let shared = Complete.sharedSuggestions(paths: await loadShared(), query: t.query)
                guard mine == seq else { return }
                mention.shared = shared
                showMention()
            }
            guard !t.query.isEmpty, !sameRepoQuery else { return }
            repoTask = Task {
                try? await Task.sleep(for: .milliseconds(200))
                guard !Task.isCancelled, mine == seq else { return }
                let files = await searchRepoFiles(t.query)
                guard !Task.isCancelled, mine == seq else { return }
                repoQuery = t.query
                repoFiles = files
                mention.repo = files
                showMention()
            }
        }
    }

    private func showMention() {
        show(Complete.mergeMentionItems(members: mention.members, shared: mention.shared, repoFiles: mention.repo))
    }

    private func show(_ list: [Complete.Suggestion]) {
        items = list
        selected = min(selected, max(0, list.count - 1))
    }

    private func loadSkills() async -> [Complete.Skill] {
        if skillsTask == nil {
            skillsTask = Task {
                let j = try? await req("listSkills")
                return (j?.array ?? []).map {
                    Complete.Skill(name: $0["name"]?.string ?? "", description: $0["description"]?.string ?? "", source: $0["source"]?.string ?? "")
                }
            }
        }
        let list = await skillsTask?.value ?? []
        if list.isEmpty { skillsTask = nil } // 못 읽었으면 다음에 다시
        return list
    }

    private func loadShared() async -> [String] {
        if let sharedPaths { return sharedPaths }
        if sharedTask == nil {
            // 동기화를 기다리지 않고 매니페스트만 읽는 명령. 코어에 없거나 실패하면 nil → 빈 목록
            sharedTask = Task {
                guard let j = try? await req("listSharedManifest") else { return nil }
                return (j.array ?? []).compactMap { $0["path"]?.string }
            }
        }
        guard let t = sharedTask else { return [] }
        let paths = await t.value
        if sharedTask == t { // 기다리는 사이 invalidateShared 로 비워졌으면 옛 값을 캐시하지 않는다
            sharedTask = nil
            if let paths { sharedPaths = paths }
        }
        return paths ?? []
    }

    private func searchRepoFiles(_ query: String) async -> [Complete.Suggestion] {
        guard let j = try? await req("listRepoFiles", ["query": .string(query)]) else { return [] }
        return (j.array ?? []).map {
            Complete.repoSuggestion(name: $0["name"]?.string ?? "", path: $0["path"]?.string ?? "", mention: $0["mention"]?.string ?? "")
        }
    }

    func move(_ delta: Int) {
        guard !items.isEmpty else { return }
        selected = (selected + delta + items.count) % items.count
    }

    func choose(_ i: Int) {
        finishComposition?() // 조합 중인 글자가 고른 뒤 다시 들어가지 않게
        guard let t = trigger, items.indices.contains(i) else { return }
        let e = Complete.applyChoice(text, caret: caret, trigger: t, insert: items[i].insert)
        text = e.value
        caret = e.caret
        pushSerial += 1
        focusSerial += 1
        close()
    }

    // MARK: 보내기

    func send() {
        finishComposition?() // ⌘Enter·[보내기] 클릭 때 조합 중인 글자를 먼저 확정한다
        let raw = text
        let typed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sending, !(typed.isEmpty && attachments.isEmpty), let room else { return }
        // [Claude] 상태의 일반 글은 @claude 를 붙여 보낸다. / 로 시작하는 글은 어느 상태든 Claude 에게 간다
        let toClaude = mode == .claude
        if Complete.startsWithClaude(Complete.outgoing(typed, toClaude: toClaude)) && app.claude?.loggedIn != true {
            needLogin = true
            return
        }
        sending = true
        sendGen += 1
        let gen = sendGen
        let sendingList = attachments
        Task {
            // 첨부를 먼저 올린다. 올리기 실패면 보내지 않는다
            if await upload(sendingList, room: room), gen == sendGen {
                let paths = sendingList.compactMap { a in attachments.first { $0.id == a.id }?.uploaded }
                let out = Complete.outgoing(Complete.withAttachments(typed, paths: paths), toClaude: toClaude)
                if let sent = try? await room.req("sendMessage", ["text": .string(out)]), gen == sendGen {
                    room.didSend(sent)
                    clearSent(raw)
                    attachments.removeAll { a in sendingList.contains { $0.id == a.id } }
                    close()
                }
            }
            guard gen == sendGen else { return } // 취소됨 — 이미 정리했다
            sending = false
            uploading = false
            focusSerial += 1
        }
    }

    /// 보내는 동안 이어서 친 글은 지우지 않는다: 같으면 비우고, 앞부분이 그대로면 보낸 만큼만 떼고, 아니면 그대로 둔다
    private func clearSent(_ sent: String) {
        guard let rest = SendRemainder.after(sent: sent, current: text) else { return }
        setText(rest)
    }

    /// 큰 첨부를 올리는 중 [취소]. 코어는 올리기를 멈추지 못해 기다리기만 그만둔다(이미 올라간 파일은 공유 파일에 남을 수 있다)
    func cancelSend() {
        guard sending else { return }
        sendGen += 1
        sending = false
        uploading = false
        app.toast("보내기를 취소했어요")
    }
}

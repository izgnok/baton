import SwiftUI

/// 사이드바 열기·닫기 버튼(방 화면 머리줄·홈이 같이 쓴다)
struct SidebarToggle: View {
    let app: AppModel

    var body: some View {
        Button { app.sidebarOpen.toggle() } label: {
            Image(systemName: "sidebar.left").font(.system(size: 14, weight: .regular)).foregroundStyle(Theme.sub)
                .frame(width: 24, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("사이드바 보기·숨기기 ⌘\\")
    }
}

/// 왼쪽 사이드바: 내가 참여한 방을 고정됨 · 카테고리 · 분류 안 됨으로 나눠 보여 준다
struct Sidebar: View {
    let app: AppModel
    @Local private var rooms: [SidebarRoom] = []
    /// 방 id → 방장 id(이름 바꾸기는 방장만)
    @Local private var owners: [Int: Int] = [:]
    @Local private var categories: [SidebarCategory] = []
    @Local private var loaded = false
    @Local private var sheet: SidebarSheet?
    /// 끌어 온 것을 놓을 수 있는 곳 중 지금 위에 있는 곳(강조용)
    @Local private var dropTarget: String?

    enum SidebarSheet: Identifiable {
        case create, join, newCategory
        case renameCategory(SidebarCategory), deleteCategory(SidebarCategory)
        case renameRoom(SidebarRoom), leaveRoom(SidebarRoom)

        var id: String {
            switch self {
            case .create: "create"
            case .join: "join"
            case .newCategory: "newCategory"
            case .renameCategory(let c): "renameCategory\(c.id)"
            case .deleteCategory(let c): "deleteCategory\(c.id)"
            case .renameRoom(let r): "renameRoom\(r.id)"
            case .leaveRoom(let r): "leaveRoom\(r.id)"
            }
        }
    }

    private var currentRoomId: Int? {
        if case .room(let id, _, _) = app.screen { id } else { nil }
    }

    private var sections: [SidebarSection] { SidebarLayout.sections(rooms: rooms, categories: categories) }

    var body: some View {
        VStack(spacing: 0) {
            Color.clear.frame(height: 40) // 신호등 버튼 자리
            HStack(spacing: 6) {
                Button("새 방 만들기") { sheet = .create }.buttonStyle(.baton(.primary, .small))
                Button("초대 코드로 참가") { sheet = .join }.buttonStyle(.baton(.secondary, .small))
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)

            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(sections, id: \.key) { section in sectionView(section) }
                    Button("카테고리 추가") { sheet = .newCategory }
                        .buttonStyle(.text)
                        .padding(.leading, 6)
                        .padding(.top, 8)
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Theme.panel)
        .sheet(item: $sheet) { which in sheetContent(which) }
        .task(id: app.roomsVersion) { await load() }
    }

    // MARK: 칸

    @ViewBuilder
    private func sectionView(_ section: SidebarSection) -> some View {
        sectionHeader(section)
        if !section.collapsed {
            ForEach(section.rooms, id: \.id) { r in roomRow(r, in: section) }
            if case .unsorted = section.kind, loaded, rooms.isEmpty {
                Text("아직 참여 중인 방이 없어요").typo(.ui).foregroundStyle(Theme.sub).padding(.horizontal, 12).padding(.vertical, 6)
            }
        }
    }

    private func sectionHeader(_ section: SidebarSection) -> some View {
        let key = "sec:\(section.key)"
        return Group {
            switch section.kind {
            case .pinned:
                Text("고정됨").typo(.captionStrong).foregroundStyle(Theme.sub)
            case .unsorted:
                Text("분류 안 됨").typo(.captionStrong).foregroundStyle(Theme.sub)
            case .category(let c):
                Button { Task { await updateCategory(c, ["collapsed": .bool(!c.collapsed)]) } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: c.collapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size: 10, weight: .semibold)).frame(width: 10)
                        Text(c.name).typo(.uiStrong).lineLimit(1).truncationMode(.tail)
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Theme.text)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(c.name)
                .contextMenu {
                    Button("이름 바꾸기") { sheet = .renameCategory(c) }
                    Button("삭제") { sheet = .deleteCategory(c) }
                }
                .draggable("cat:\(c.id)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .frame(height: 28)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(dropTarget == key ? Theme.accentSoft : .clear))
        .padding(.top, 8)
        .dropDestination(for: String.self) { items, _ in
            guard let item = items.first else { return false }
            Task { await handleDrop(item, into: section, before: nil) }
            return true
        } isTargeted: { dropTarget = $0 ? key : (dropTarget == key ? nil : dropTarget) }
    }

    private func roomRow(_ r: SidebarRoom, in section: SidebarSection) -> some View {
        let current = currentRoomId == r.id
        let key = "row:\(section.key):\(r.id)"
        return Button { app.openRoom(r.id) } label: {
            Text(r.name).typo(current ? .uiStrong : .ui).foregroundStyle(Theme.text)
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .frame(height: 28)
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(current || dropTarget == key ? Theme.accentSoft : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(r.name)
        .contextMenu { roomMenu(r, in: section) }
        .draggable("room:\(r.id)")
        .dropDestination(for: String.self) { items, _ in
            guard let item = items.first else { return false }
            Task { await handleDrop(item, into: section, before: r) }
            return true
        } isTargeted: { dropTarget = $0 ? key : (dropTarget == key ? nil : dropTarget) }
    }

    @ViewBuilder
    private func roomMenu(_ r: SidebarRoom, in section: SidebarSection) -> some View {
        if r.pinned {
            // 카테고리 값은 그대로 두어 원래 카테고리로 돌아간다
            Button("고정 해제") { Task { await place(r, pinned: false, categoryId: r.categoryId, position: r.position) } }
        } else {
            Button("고정") {
                let last = rooms.filter(\.pinned).map(\.position).max()
                Task { await place(r, pinned: true, categoryId: r.categoryId, position: SidebarLayout.position(between: last, and: nil)) }
            }
        }
        Menu("카테고리로 옮기기") {
            ForEach(categories, id: \.id) { c in
                Button(c.name) {
                    let last = rooms.filter { !$0.pinned && $0.categoryId == c.id && $0.id != r.id }.map(\.position).max()
                    Task { await place(r, pinned: false, categoryId: c.id, position: SidebarLayout.position(between: last, and: nil)) }
                }
            }
            if !categories.isEmpty { Divider() }
            Button("분류 안 됨") { Task { await place(r, pinned: false, categoryId: nil, position: 0) } }
        }
        if owners[r.id] == app.user?["id"]?.int {
            Button("이름 바꾸기") { sheet = .renameRoom(r) }
        }
        Divider()
        Button("나가기") { sheet = .leaveRoom(r) }
    }

    // MARK: 시트

    @ViewBuilder
    private func sheetContent(_ which: SidebarSheet) -> some View {
        switch which {
        case .create:
            FormSheet(
                title: "방 이름을 정해 주세요", submitLabel: "방 만들기",
                fields: [.init(id: "name", label: "방 이름", placeholder: "예: 결제 개선")],
                onSubmit: { v in
                    let room = try await app.call("createRoom", .object(["name": .string(v["name"] ?? "")]), toast: false)
                    app.toast("방을 만들었어요")
                    if let id = room["id"]?.int { app.openRoom(id) }
                })
        case .join:
            FormSheet(
                title: "초대 코드를 입력해 주세요", submitLabel: "참가하기",
                fields: [.init(id: "code", label: "초대 코드", placeholder: "ABC123")],
                errors: ["NOT_FOUND": "초대 코드를 찾을 수 없어요"],
                onSubmit: { v in
                    let room = try await app.call("joinRoom", .object(["inviteCode": .string(v["code"] ?? "")]), toast: false)
                    app.toast("방에 참가했어요")
                    if let id = room["id"]?.int { app.openRoom(id) }
                })
        case .newCategory:
            FormSheet(
                title: "카테고리 이름을 정해 주세요", submitLabel: "추가",
                fields: [.init(id: "name", label: "카테고리 이름", placeholder: "예: 채용 플랫폼")],
                errors: Self.nameErrors,
                onSubmit: { v in
                    _ = try await app.call("createCategory", .object(["name": .string(v["name"] ?? "")]), toast: false)
                    app.roomsVersion += 1
                })
        case .renameCategory(let c):
            FormSheet(
                title: "카테고리 이름 바꾸기", submitLabel: "저장",
                fields: [.init(id: "name", label: "카테고리 이름", value: c.name)],
                errors: Self.nameErrors,
                onSubmit: { v in
                    _ = try await app.call("updateCategory", .object(["id": .number(Double(c.id)), "name": .string(v["name"] ?? "")]), toast: false)
                    app.roomsVersion += 1
                })
        case .deleteCategory(let c):
            ConfirmSheet(title: "카테고리를 삭제할까요?", message: "안에 있던 방은 분류 안 됨으로 옮겨져요",
                         confirmLabel: "삭제", danger: true) {
                Task {
                    _ = try? await app.call("deleteCategory", .object(["id": .number(Double(c.id))]))
                    app.roomsVersion += 1
                }
            }
        case .renameRoom(let r):
            FormSheet(
                title: "방 이름 바꾸기", submitLabel: "저장",
                fields: [.init(id: "name", label: "방 이름", value: r.name)],
                onSubmit: { v in
                    _ = try await app.call("renameRoom", .object(["roomId": .number(Double(r.id)), "name": .string(v["name"] ?? "")]), toast: false)
                    app.roomsVersion += 1
                })
        case .leaveRoom(let r):
            ConfirmSheet(title: "방에서 나갈까요?",
                         message: owners[r.id] == app.user?["id"]?.int ? "방장이 나가면 먼저 들어온 참여자가 방장이 돼요" : "나간 뒤에도 초대 코드로 다시 들어올 수 있어요",
                         confirmLabel: "나가기", danger: true) {
                Task { await leave(r) }
            }
        }
    }

    private static let nameErrors = ["INVALID_INPUT": "카테고리 이름은 1~40자로 적어 주세요"]

    // MARK: 서버 호출

    private func place(_ r: SidebarRoom, pinned: Bool, categoryId: Int?, position: Double) async {
        _ = try? await app.call("placeRoom", .object([
            "roomId": .number(Double(r.id)), "pinned": .bool(pinned),
            "categoryId": categoryId.map { .number(Double($0)) } ?? .null, "position": .number(position),
        ]))
        app.roomsVersion += 1
    }

    private func updateCategory(_ c: SidebarCategory, _ fields: [String: JSON]) async {
        var a = fields
        a["id"] = .number(Double(c.id))
        _ = try? await app.call("updateCategory", .object(a))
        app.roomsVersion += 1
    }

    private func leave(_ r: SidebarRoom) async {
        do {
            _ = try await app.call("leaveRoom", .object(["roomId": .number(Double(r.id))]))
        } catch { return }
        app.toast("방에서 나왔어요")
        if currentRoomId == r.id { app.screen = .rooms }
        app.roomsVersion += 1
    }

    // MARK: 끌어서 놓기

    /// 방("room:id")은 놓은 칸의 `before` 줄 앞으로(없으면 칸 맨 끝), 카테고리("cat:id")는 놓은 카테고리 제목 자리로
    private func handleDrop(_ item: String, into section: SidebarSection, before: SidebarRoom?) async {
        dropTarget = nil
        if item.hasPrefix("room:"), let id = Int(item.dropFirst(5)), let room = rooms.first(where: { $0.id == id }) {
            guard before?.id != id else { return }
            switch section.kind {
            case .unsorted:
                await place(room, pinned: false, categoryId: nil, position: 0) // 분류 안 됨은 최근 대화 순이라 자리가 없다
            case .pinned:
                await place(room, pinned: true, categoryId: room.categoryId, position: Self.slot(section.rooms, before: before, skip: id))
            case .category(let c):
                await place(room, pinned: false, categoryId: c.id, position: Self.slot(section.rooms, before: before, skip: id))
            }
        } else if item.hasPrefix("cat:"), let id = Int(item.dropFirst(4)), case .category(let target) = section.kind, id != target.id {
            let sorted = categories.sorted { ($0.position, $0.id) < ($1.position, $1.id) }
            guard let from = sorted.firstIndex(where: { $0.id == id }), let to = sorted.firstIndex(where: { $0.id == target.id }) else { return }
            let rest = sorted.filter { $0.id != id }
            let ti = rest.firstIndex(where: { $0.id == target.id })! // target 은 id 와 달라 rest 에 있다
            // 아래로 끌면 대상 다음 자리, 위로 끌면 대상 앞자리
            let position = from < to
                ? SidebarLayout.position(between: target.position, and: ti + 1 < rest.count ? rest[ti + 1].position : nil)
                : SidebarLayout.position(between: ti > 0 ? rest[ti - 1].position : nil, and: target.position)
            if let c = sorted.first(where: { $0.id == id }) { await updateCategory(c, ["position": .number(position)]) }
        }
    }

    /// 방 `skip` 을 뺀 줄에서 `before` 앞 자리의 position(없으면 맨 끝)
    private static func slot(_ list: [SidebarRoom], before: SidebarRoom?, skip: Int) -> Double {
        let rest = list.filter { $0.id != skip }
        guard let b = before, let i = rest.firstIndex(where: { $0.id == b.id }) else {
            return SidebarLayout.position(between: rest.last?.position, and: nil)
        }
        return SidebarLayout.position(between: i > 0 ? rest[i - 1].position : nil, and: b.position)
    }

    // MARK: 읽기

    private func load() async {
        if let j = try? await app.call("listRooms") {
            let list = j["rooms"]?.array ?? []
            rooms = list.compactMap { r in
                guard let id = r["id"]?.int else { return nil }
                return SidebarRoom(id: id, name: r["name"]?.string ?? "", pinned: r["pinned"]?.bool ?? false, categoryId: r["categoryId"]?.int,
                                   position: r["position"]?.number ?? 0, lastActivityAt: r["lastActivityAt"]?.number ?? 0)
            }
            owners = Dictionary(list.compactMap { r in r["id"]?.int.flatMap { id in r["ownerId"]?.int.map { (id, $0) } } }, uniquingKeysWith: { a, _ in a })
            categories = (j["categories"]?.array ?? []).compactMap { c in
                guard let id = c["id"]?.int else { return nil }
                return SidebarCategory(id: id, name: c["name"]?.string ?? "", position: c["position"]?.number ?? 0, collapsed: c["collapsed"]?.bool ?? false)
            }
            for r in rooms { app.roomNames[r.id] = r.name }
        }
        loaded = true
        app.roomsLoaded = true
    }
}

private extension SidebarSection {
    /// 칸을 가리키는 값(ForEach·놓을 곳 구분)
    var key: String {
        switch kind {
        case .pinned: "pinned"
        case .category(let c): "cat\(c.id)"
        case .unsorted: "unsorted"
        }
    }

    var collapsed: Bool {
        if case .category(let c) = kind { c.collapsed } else { false }
    }
}

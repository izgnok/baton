import SwiftUI
import Observation

/// 이 방에서 쓸 내 도구(커넥터) 목록 상태. 목록은 코어가 `claude mcp list` 로 읽고(8초쯤), 끄는 목록은 이 맥 설정이 기준이다
@MainActor @Observable
final class ToolsModel {
    struct Server: Identifiable, Equatable {
        var id: String { name }
        var name: String
        var group: String
        var status: String
    }

    @ObservationIgnored private unowned let room: RoomModel
    /// nil 이면 아직 모름(처음 여는 중)
    var servers: [Server]?
    var disabled: Set<String> = []
    var loading = false
    var failed = false

    init(room: RoomModel) { self.room = room }

    private func apply(_ j: JSON) {
        if let list = j["servers"]?.array {
            servers = list.compactMap { s in
                guard let name = s["name"]?.string else { return nil }
                return Server(name: name, group: s["group"]?.string ?? "local", status: s["status"]?.string ?? "")
            }
        }
        disabled = Set((j["disabled"]?.array ?? []).compactMap(\.string))
    }

    /// 팝오버를 열 때: 캐시를 먼저 보이고, 뒤에서 새로 읽는다
    func open() async {
        if let cached = try? await room.req("mcpCached", toast: false) { apply(cached) }
        guard !loading else { return }
        loading = true
        failed = false
        defer { loading = false }
        do { apply(try await room.req("mcpRefresh", timeout: .seconds(90), toast: false)) } catch { failed = servers == nil }
    }

    func enabled(_ name: String) -> Bool { !disabled.contains(name) }

    func set(_ name: String, enabled: Bool) {
        let before = disabled
        if enabled { disabled.remove(name) } else { disabled.insert(name) }
        Task {
            do {
                let r = try await room.req("setMcpEnabled", ["name": .string(name), "enabled": .bool(enabled)])
                disabled = Set(r.array?.compactMap(\.string) ?? Array(disabled))
            } catch {
                disabled = before // 설정 파일에 못 썼으면 스위치를 되돌린다(오류는 토스트로 이미 알림)
            }
        }
    }

    var offCount: Int { (servers ?? []).filter { disabled.contains($0.name) }.count }
}

/// 입력창 [도구] 버튼의 팝오버: 묶음별 커넥터 목록 + 상태 배지 + 스위치
struct ToolsPopover: View {
    let tools: ToolsModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: 1)
            content
        }
        .frame(width: 340)
        .background(Theme.bg)
        .task { await tools.open() }
    }

    private var header: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text("이 방에서 쓸 내 도구").typo(.uiStrong).foregroundStyle(Theme.text)
                Text("내 요청에만 적용돼요").typo(.caption).foregroundStyle(Theme.sub)
            }
            Spacer(minLength: 8)
            if tools.loading {
                ProgressView().controlSize(.small)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    @ViewBuilder private var content: some View {
        if let servers = tools.servers {
            if servers.isEmpty {
                Text("연결된 도구가 없어요").typo(.ui).foregroundStyle(Theme.sub).padding(16)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(ComposerText.mcpSummary(total: servers.count, off: tools.offCount))
                            .typo(.caption).foregroundStyle(Theme.sub).padding(.horizontal, 16).padding(.top, 8)
                        ForEach(ComposerText.mcpGroups, id: \.key) { g in
                            let rows = servers.filter { $0.group == g.key }
                            if !rows.isEmpty {
                                Text(g.title).typo(.captionStrong).foregroundStyle(Theme.sub)
                                    .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 4)
                                ForEach(rows) { row($0) }
                            }
                        }
                    }
                    .padding(.bottom, 8)
                }
                // 팝오버 안 ScrollView 는 maxHeight 만 주면 가장 작은 높이로 접힌다 → 줄 수로 높이를 정한다(넘치면 스크롤)
                .frame(height: min(420, Self.listHeight(servers)))
            }
        } else if tools.failed {
            Text("도구 목록을 불러오지 못했어요").typo(.ui).foregroundStyle(Theme.dangerText).padding(16)
        } else {
            Text("불러오는 중…").typo(.ui).foregroundStyle(Theme.sub).padding(16)
        }
    }

    /// 요약 줄 + 묶음 제목 + 줄(30)의 높이 합
    private static func listHeight(_ servers: [ToolsModel.Server]) -> CGFloat {
        let groups = Set(servers.map(\.group)).count
        return 28 + CGFloat(groups) * 36 + CGFloat(servers.count) * 30 + 8
    }

    private func row(_ s: ToolsModel.Server) -> some View {
        let on = tools.enabled(s.name)
        let badge = ComposerText.mcpBadge(status: s.status, enabled: on)
        let name = ComposerText.mcpDisplayName(s.name, group: s.group)
        return HStack(spacing: 8) {
            Text(name).typo(.ui).foregroundStyle(on ? Theme.text : Theme.sub)
                .lineLimit(1).truncationMode(.tail).help(s.name)
            Spacer(minLength: 4)
            if !badge.isEmpty {
                Text(badge).typo(.caption).foregroundStyle(color(s.status, on)).lineLimit(1).fixedSize()
            }
            Toggle("", isOn: Binding(get: { tools.enabled(s.name) }, set: { tools.set(s.name, enabled: $0) }))
                .toggleStyle(.switch).controlSize(.small).labelsHidden()
                .accessibilityLabel("\(name) 켜기")
        }
        .padding(.horizontal, 16).frame(height: 30)
    }

    private func color(_ status: String, _ on: Bool) -> Color {
        if !on { return Theme.sub }
        switch status {
        case "connected": return Theme.accentText
        case "failed": return Theme.dangerText
        case "needsAuth": return Theme.warnText
        default: return Theme.sub
        }
    }
}

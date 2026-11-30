import Foundation

/// 입력창 선택 상자(모델·노력·권한)와 도구 팝오버 문구(화면과 무관한 순수 함수)
public enum ComposerText {
    // MARK: 모델·노력

    /// 모델 상자 글. 내가 안 바꿨으면 방 설정 값 그대로(꼬리 없음), 방 설정도 비어 있으면 "모델 · 내 설정"
    public static func modelTitle(mine: String, roomDefault: String) -> String {
        let v = mine.isEmpty ? roomDefault : mine
        return v.isEmpty ? "모델 · 내 설정" : Format.modelLabel(v)
    }

    public static func effortTitle(mine: String, roomDefault: String) -> String {
        let v = mine.isEmpty ? roomDefault : mine
        return v.isEmpty ? "노력 · 내 설정" : "노력 \(Format.effortLabel(v))"
    }

    /// 메뉴 항목(값, 글). 방 설정 값은 이름 뒤에 "(기본값)" 을 붙이고 값을 비운다(고르면 방 설정을 따른다).
    /// 방 설정이 비어 있으면 맨 위에 "내 Claude 설정 (기본값)"
    public static func options(_ values: [String], roomDefault: String, label: (String) -> String) -> [(String, String)] {
        if roomDefault.isEmpty { return [("", "내 Claude 설정 (기본값)")] + values.map { ($0, label($0)) } }
        let list = values.contains(roomDefault) ? values : [roomDefault] + values
        return list.map { $0 == roomDefault ? ("", "\(label($0)) (기본값)") : ($0, label($0)) }
    }

    /// 내가 바꾼 상자에 붙는 툴팁
    public static func roomSettingHelp(model: String, effort: String) -> String {
        "방 설정: \(PanelText.modelSummary(model: model, effort: effort))"
    }

    // MARK: 권한

    public struct PermissionMode: Equatable, Sendable {
        public var value: String
        public var label: String
        public var detail: String
    }

    /// claude --permission-mode 값과 같다. 첫 칸이 기본
    public static let permissionModes: [PermissionMode] = [
        .init(value: "auto", label: "자동", detail: "Claude가 권한 결정을 처리해요"),
        .init(value: "manual", label: "수동", detail: "바꾸기 전에 항상 확인해요"),
        .init(value: "acceptEdits", label: "편집 자동 수락", detail: "파일 편집은 묻지 않아요"),
        .init(value: "plan", label: "계획", detail: "바꾸기 전에 계획부터 세워요"),
        .init(value: "bypassPermissions", label: "권한 무시", detail: "모두 묻지 않아요"),
    ]

    public static let defaultPermission = "auto"
    public static let bypassPermission = "bypassPermissions"
    public static let bypassConfirmMessage = "모든 도구를 묻지 않고 실행해요. 이 방, 내 요청에만 적용돼요"

    private static func mode(_ value: String) -> PermissionMode? { permissionModes.first { $0.value == value } }

    /// 권한 상자 글: "권한 자동". 모르는 값은 그대로 보인다
    public static func permissionTitle(_ value: String) -> String { "권한 \(mode(value)?.label ?? value)" }

    /// 메뉴 항목 한 줄: "자동 — Claude가 권한 결정을 처리해요"
    public static func permissionItem(_ m: PermissionMode) -> String { "\(m.label) — \(m.detail)" }

    // MARK: 도구(커넥터)

    /// 묶음 키 순서와 제목
    public static let mcpGroups: [(key: String, title: String)] = [
        ("local", "내 맥에 설치한 도구"), ("account", "Claude 계정에 연결한 도구"), ("plugin", "플러그인 도구"),
    ]

    /// 상태 배지. 스위치가 꺼져 있으면 "꺼짐", 켰는데 목록이 아직 꺼진 상태로 읽은 거면 "확인 전"
    public static func mcpBadge(status: String, enabled: Bool) -> String {
        if !enabled { return "꺼짐" }
        switch status {
        case "connected": return "연결됨"
        case "failed": return "실패"
        case "needsAuth": return "로그인 필요"
        case "disabled": return "확인 전"
        default: return ""
        }
    }

    /// 줄에 보이는 이름: 계정 커넥터의 "claude.ai ", 플러그인의 "plugin:" 머리는 묶음 제목이 말해 주므로 뗀다
    public static func mcpDisplayName(_ name: String, group: String) -> String {
        for prefix in group == "account" ? ["claude.ai "] : group == "plugin" ? ["plugin:"] : [] where name.hasPrefix(prefix) {
            return String(name.dropFirst(prefix.count))
        }
        return name
    }

    /// 도구 팝오버 머리 글(몇 개 켜져 있는지)
    public static func mcpSummary(total: Int, off: Int) -> String { off == 0 ? "도구 \(total)개 모두 켜짐" : "도구 \(total)개 중 \(off)개 꺼짐" }
}

import Testing
@testable import BatonKit

@Suite struct ComposerTextTests {
    @Test func modelAndEffortTitlesHaveNoRoomDefaultTail() {
        // 안 바꾸면 방 설정 값 그대로, 바꾸면 내 값
        #expect(ComposerText.modelTitle(mine: "", roomDefault: "claude-opus-5-5") == "Opus 5.5")
        #expect(ComposerText.modelTitle(mine: "claude-fable-5-2", roomDefault: "claude-opus-5-5") == "Fable 5.2")
        #expect(ComposerText.modelTitle(mine: "", roomDefault: "") == "모델 · 내 설정")
        #expect(ComposerText.effortTitle(mine: "", roomDefault: "high") == "노력 높음")
        #expect(ComposerText.effortTitle(mine: "low", roomDefault: "high") == "노력 낮음")
        #expect(ComposerText.effortTitle(mine: "", roomDefault: "") == "노력 · 내 설정")
    }

    @Test func followRoomOptionAndHelp() {
        let label = { (v: String) in v.uppercased() }
        let o = ComposerText.options(["a", "b"], roomDefault: "b", label: label)
        #expect(o.map(\.0) == ["a", ""] && o.map(\.1) == ["A", "B (기본값)"])
        let extra = ComposerText.options(["a"], roomDefault: "z", label: label)
        #expect(extra.map(\.0) == ["", "a"] && extra.map(\.1) == ["Z (기본값)", "A"])
        let none = ComposerText.options(["a"], roomDefault: "", label: label)
        #expect(none.map(\.0) == ["", "a"] && none.map(\.1) == ["내 Claude 설정 (기본값)", "A"])
        #expect(ComposerText.roomSettingHelp(model: "claude-opus-5-5", effort: "high") == "방 설정: Opus 5.5 · 높음")
        #expect(ComposerText.roomSettingHelp(model: "", effort: "") == "방 설정: 내 Claude 설정")
    }

    @Test func permissionModes() {
        #expect(ComposerText.permissionModes.map(\.value) == ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"])
        #expect(ComposerText.permissionModes.first?.value == ComposerText.defaultPermission)
        #expect(ComposerText.permissionTitle("auto") == "권한 자동")
        #expect(ComposerText.permissionTitle("acceptEdits") == "권한 편집 자동 수락")
        #expect(ComposerText.permissionTitle("zzz") == "권한 zzz")
        #expect(ComposerText.permissionItem(ComposerText.permissionModes[0]) == "자동 — Claude가 권한 결정을 처리해요")
        #expect(ComposerText.permissionItem(ComposerText.permissionModes[4]) == "권한 무시 — 모두 묻지 않아요")
    }

    @Test func mcpTexts() {
        #expect(ComposerText.mcpBadge(status: "connected", enabled: true) == "연결됨")
        #expect(ComposerText.mcpBadge(status: "failed", enabled: true) == "실패")
        #expect(ComposerText.mcpBadge(status: "needsAuth", enabled: true) == "로그인 필요")
        #expect(ComposerText.mcpBadge(status: "connected", enabled: false) == "꺼짐")
        #expect(ComposerText.mcpBadge(status: "disabled", enabled: true) == "확인 전")
        #expect(ComposerText.mcpDisplayName("claude.ai Gmail", group: "account") == "Gmail")
        #expect(ComposerText.mcpDisplayName("plugin:context7:context7", group: "plugin") == "context7:context7")
        #expect(ComposerText.mcpDisplayName("claude.ai Gmail", group: "local") == "claude.ai Gmail")
        #expect(ComposerText.mcpGroups.map(\.key) == ["local", "account", "plugin"])
        #expect(ComposerText.mcpSummary(total: 5, off: 0) == "도구 5개 모두 켜짐")
        #expect(ComposerText.mcpSummary(total: 5, off: 2) == "도구 5개 중 2개 꺼짐")
    }
}

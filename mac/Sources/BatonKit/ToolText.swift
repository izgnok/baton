import Foundation

/// 채팅의 도구 호출 줄·승인 대기 문구에 쓰는 한국어 이름과 한 줄 요약(UI 점검표 CH6)
public enum ToolText {
    private static let labels: [String: String] = [
        "Write": "파일 쓰기", "Edit": "파일 고치기", "MultiEdit": "파일 고치기", "Read": "파일 읽기",
        "Bash": "명령 실행", "Grep": "내용 찾기", "Glob": "파일 찾기",
        "WebFetch": "웹 페이지 읽기", "WebSearch": "웹 검색", "NotebookEdit": "노트북 고치기",
        "Task": "서브에이전트", "Agent": "서브에이전트", "TodoWrite": "할 일 정리",
        "ToolSearch": "도구 찾기", "AskUserQuestion": "Claude 질문", "SendMessage": "에이전트에 메시지 보내기",
        // Baton 방 도구(approveMcp.js)
        "mcp__rooms__room_repos": "방 레포 보기", "mcp__rooms__local_repos": "내 PC 레포 찾기",
        "mcp__rooms__room_set_repo": "레포 정하기", "mcp__rooms__room_remove_repo": "레포 빼기",
        "mcp__rooms__room_open_folder": "사본 폴더 열기", "mcp__rooms__room_relink": "원본 다시 잇기",
        "mcp__rooms__room_reclone": "사본 다시 받기", "mcp__rooms__git_read": "git 읽기",
    ]

    /// 승인 요청용 도구와 할 일 목록 도구(목록 카드로 그린다)는 채팅·진행 줄에 보여 주지 않는다
    public static func isHidden(_ name: String?) -> Bool { name == "mcp__rooms__approve" || name == PlanList.toolName }

    /// 도구 이름 → 화면 이름. 표에 없으면 원래 이름, `mcp__<서버>__<도구>` 는 "<서버> · <도구>"
    public static func label(_ name: String?) -> String {
        guard let name, !name.isEmpty else { return "도구" }
        if let l = labels[name] { return l }
        if name.hasPrefix("mcp__"), let r = name.dropFirst(5).range(of: "__"), r.upperBound < name.endIndex {
            let rest = name.dropFirst(5)
            return "\(rest[..<r.lowerBound]) · \(rest[r.upperBound...])"
        }
        return name
    }

    /// 홈 폴더로 시작하면 `~` 로 줄인다
    public static func shortPath(_ path: String, home: String = NSHomeDirectory()) -> String {
        guard !home.isEmpty, home != "/" else { return path }
        if path == home { return "~" }
        return path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }

    /// 원격 주소 끝의 레포 이름(`git@x:team/insight.git` → `insight`)
    private static func repoName(_ remote: String) -> String {
        let last = remote.split(whereSeparator: { $0 == "/" || $0 == ":" }).last.map(String.init) ?? ""
        return last.hasSuffix(".git") ? String(last.dropLast(4)) : last
    }

    private static func repoTag(_ input: JSON?) -> String { input?["repoId"]?.int.map { "#\($0)" } ?? "" }

    /// (이름, 뒤에 붙는 값). 값은 한 줄이며 길이는 자르지 않는다(화면이 말줄임)
    public static func summary(name: String?, input: JSON?) -> (label: String, detail: String) {
        let text = { (key: String) in input?[key]?.string ?? "" }
        let detail: String
        switch name {
        case "Write", "Edit", "MultiEdit", "Read": detail = shortPath(text("file_path"))
        case "NotebookEdit": detail = shortPath(text("notebook_path"))
        case "Bash": detail = text("command")
        case "Grep", "Glob": detail = text("pattern")
        case "WebFetch": detail = text("url")
        case "WebSearch": detail = text("query")
        case "Task", "Agent": detail = text("description")
        case "ToolSearch", "mcp__rooms__local_repos": detail = text("query")
        case "mcp__rooms__room_set_repo":
            let name = text("name").isEmpty ? repoName(text("remoteUrl")) : text("name")
            let branch = [text("baseBranch"), text("workBranch")].filter { !$0.isEmpty }.joined(separator: " → ")
            detail = [name, branch].filter { !$0.isEmpty }.joined(separator: " · ")
        case "mcp__rooms__room_remove_repo", "mcp__rooms__room_open_folder", "mcp__rooms__room_reclone":
            detail = repoTag(input)
        case "mcp__rooms__room_relink":
            detail = [repoTag(input), shortPath(text("path"))].filter { !$0.isEmpty }.joined(separator: " → ")
        case "mcp__rooms__git_read":
            detail = ([shortPath(text("repo")).split(separator: "/").last.map(String.init) ?? ""] + (input?["args"]?.array?.compactMap(\.string) ?? [])).filter { !$0.isEmpty }.joined(separator: " ")
        case "AskUserQuestion": detail = input?["questions"]?.array?.first?["question"]?.string ?? ""
        case "SendMessage": detail = text("to")
        default: detail = ""
        }
        return (label(name), detail.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: " "))
    }

    /// 펼쳤을 때 입력 JSON 대신 보여 줄 본문(SendMessage 의 보낸 글). 없으면 nil
    public static func body(name: String?, input: JSON?) -> String? {
        guard name == "SendMessage", let m = input?["message"]?.string, !m.isEmpty else { return nil }
        return m
    }
}

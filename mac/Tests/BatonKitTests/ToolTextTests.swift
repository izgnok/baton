import Testing
@testable import BatonKit

@Suite struct ToolTextTests {
    @Test func labelsAndFallback() {
        #expect(ToolText.label("Bash") == "명령 실행")
        #expect(ToolText.label("Edit") == "파일 고치기")
        #expect(ToolText.label("Grep") == "내용 찾기")
        #expect(ToolText.label("MyTool") == "MyTool")
        #expect(ToolText.label(nil) == "도구")
    }

    @Test func roomToolsAndMcpNames() {
        #expect(ToolText.label("ToolSearch") == "도구 찾기")
        #expect(ToolText.label("mcp__rooms__room_set_repo") == "레포 정하기")
        #expect(ToolText.label("mcp__rooms__git_read") == "git 읽기")
        #expect(ToolText.label("mcp__atlassian__jira_get_issue") == "atlassian · jira_get_issue")
        #expect(ToolText.label("mcp__nodelimiter") == "mcp__nodelimiter")
        #expect(ToolText.isHidden("mcp__rooms__approve") && !ToolText.isHidden("mcp__rooms__git_read"))
    }

    @Test func roomToolDetails() {
        let set = ToolText.summary(name: "mcp__rooms__room_set_repo", input: .object([
            "remoteUrl": .string("git@x.com:team/insight.git"), "baseBranch": .string("release/1.0"), "workBranch": .string("feature/X")]))
        #expect(set.label == "레포 정하기")
        #expect(set.detail == "insight · release/1.0 → feature/X")
        let named = ToolText.summary(name: "mcp__rooms__room_set_repo", input: .object(["name": .string("api"), "remoteUrl": .string("u"), "baseBranch": .string("main")]))
        #expect(named.detail == "api · main")
        let git = ToolText.summary(name: "mcp__rooms__git_read", input: .object(["repo": .string("/Users/me/x/insight"), "args": .array([.string("fetch"), .string("origin"), .string("main")])]))
        #expect(git.detail == "insight fetch origin main")
        #expect(ToolText.summary(name: "mcp__rooms__room_remove_repo", input: .object(["repoId": .number(3)])).detail == "#3")
        #expect(ToolText.summary(name: "ToolSearch", input: .object(["query": .string("select:Read")])).detail == "select:Read")
        let ask = ToolText.summary(name: "AskUserQuestion", input: .object(["questions": .array([.object(["question": .string("어느 브랜치?")])])]))
        #expect(ask.detail == "어느 브랜치?")
    }

    @Test func summaryUsesOneLineDetail() {
        let read = ToolText.summary(name: "Read", input: .object(["file_path": .string("/Users/me/a/b.js")]))
        #expect(read.label == "파일 읽기")
        #expect(read.detail == "/Users/me/a/b.js")
        let bash = ToolText.summary(name: "Bash", input: .object(["command": .string("grep -rn x src |\n head")]))
        #expect(bash.detail == "grep -rn x src | head")
        #expect(ToolText.summary(name: "Foo", input: nil).detail == "")
    }

    @Test func sendMessageShowsRecipientAndBody() {
        let input: JSON = .object(["to": .string("researcher"), "message": .string("로그도 같이 봐 줘\n끝나면 알려 줘")])
        let s = ToolText.summary(name: "SendMessage", input: input)
        #expect(s.label == "에이전트에 메시지 전송됨")
        #expect(s.detail == "researcher")
        #expect(ToolText.body(name: "SendMessage", input: input) == "로그도 같이 봐 줘\n끝나면 알려 줘")
        #expect(ToolText.body(name: "Bash", input: .object(["command": .string("ls")])) == nil)
    }

    @Test func homeBecomesTilde() {
        #expect(ToolText.shortPath("/Users/me/x/y.md", home: "/Users/me") == "~/x/y.md")
        #expect(ToolText.shortPath("/Users/meow/y.md", home: "/Users/me") == "/Users/meow/y.md")
    }
}

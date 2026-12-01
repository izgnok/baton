import Foundation
import Testing
@testable import BatonKit

@Suite struct BackgroundTasksTests {
    private func parse(_ s: String, at: Double = 100) throws -> [RunEvent] {
        RunEvent.parse(try JSONDecoder().decode(JSON.self, from: Data(s.utf8)), id: 1, at: at)
    }

    private func kinds(_ lines: [(String, Double)]) throws -> [RunEvent] {
        try lines.flatMap { try parse($0.0, at: $0.1) }
    }

    // 실제 stream-json 에서 본 모양(셸 하나를 백그라운드로 돌린 요청)
    private let shell: [(String, Double)] = [
        (#"{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"b1","run_id":"r","task_type":"local_bash","description":"Run sleep"}]}"#, 1000),
        (#"{"type":"system","subtype":"task_started","task_id":"b1","run_id":"r","tool_use_id":"t1","description":"Run sleep","is_backgrounded":true,"task_type":"local_bash"}"#, 1001),
        (#"{"type":"system","subtype":"task_updated","task_id":"b1","run_id":"r","patch":{"status":"completed","end_time":1}}"#, 9000),
        (#"{"type":"system","subtype":"task_notification","task_id":"b1","tool_use_id":"t1","status":"completed"}"#, 9001),
        (#"{"type":"system","subtype":"background_tasks_changed","tasks":[]}"#, 9002),
    ]

    @Test func parsesSystemEvents() throws {
        let started = try parse(shell[1].0)
        #expect(started.map(\.kind) == [.bgStart(id: "b1", name: "Run sleep", agent: false, type: "local_bash", detail: "Run sleep", toolUseId: "t1")])
        let list = try parse(shell[0].0)
        #expect(list.map(\.kind) == [.bgList([.init(id: "b1", name: "Run sleep", agent: false, type: "local_bash", detail: "Run sleep")])])
        #expect(try parse(shell[2].0).map(\.kind) == [.bgEnd(id: "b1")])
        // task_notification 은 서브에이전트 끝남(taskDone)과 작업 끝남(bgEnd)을 함께 낸다
        #expect(try parse(shell[3].0).map(\.kind) == [.taskDone(toolUseId: "t1"), .bgEnd(id: "b1"), .mainTaskDone(id: "b1", name: "", status: .completed)])
        // 아직 진행 중인 갱신·서브에이전트가 앞에서 기다리는 셸은 칸에 올리지 않는다
        #expect(try parse(#"{"type":"system","subtype":"task_updated","task_id":"b1","patch":{"status":"running"}}"#).isEmpty)
        #expect(try parse(#"{"type":"system","subtype":"task_started","task_id":"x","is_backgrounded":false,"owned_by_subagent":true,"task_type":"local_bash"}"#).isEmpty)
        #expect(try parse(#"{"type":"system","subtype":"task_summary","detail":"x"}"#).isEmpty)
    }

    @Test func runningThenEnded() throws {
        let running = BackgroundTasks.build(try kinds(Array(shell[0..<2])), requestRunning: true)
        #expect(running == [BackgroundTask(id: "b1", name: "Run sleep", agent: false, startedAt: 1000, type: "local_bash", detail: "Run sleep", toolUseId: "t1")])
        let ended = BackgroundTasks.build(try kinds(shell), requestRunning: true)
        #expect(ended.map(\.running) == [false])
        #expect(ended[0].title == "Run sleep")
    }

    @Test func requestEndForcesAllEnded() throws {
        let t = BackgroundTasks.build(try kinds(Array(shell[0..<2])), requestRunning: false)
        #expect(t.map(\.running) == [false])
    }

    @Test func listDropsMissingAndNeverResurrects() throws {
        let t = BackgroundTasks.build(try kinds([
            (#"{"type":"system","subtype":"task_started","task_id":"a","description":"A","task_type":"local_bash"}"#, 1),
            (#"{"type":"system","subtype":"task_started","task_id":"g","description":"탐색","task_type":"local_agent","subagent_type":"Explore"}"#, 2),
            (#"{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"g","description":"탐색","task_type":"local_agent"}]}"#, 3), // a 는 목록에 없어 끝남
            (#"{"type":"system","subtype":"task_notification","task_id":"g","status":"completed"}"#, 4),
            (#"{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"g","description":"탐색","task_type":"local_agent"}]}"#, 5), // 끝난 g 를 되살리지 않는다
        ]), requestRunning: true)
        #expect(t.map(\.id) == ["a", "g"])
        #expect(t.map(\.running) == [false, false])
        #expect(t[1].title == "서브에이전트 · 탐색")
        #expect(t[0].startedAt == 1)
    }

    @Test func visibleKeepsRunningAndLatestRequestEnded() {
        func task(_ id: String, _ running: Bool) -> BackgroundTask { .init(id: id, name: id, agent: false, startedAt: 0, running: running) }
        let v = BackgroundTasks.visible(perRequest: [[task("old", false)], [], [task("r", true), task("e", false)], []])
        #expect(v.map(\.id) == ["r", "e"])
        #expect(BackgroundTasks.visible(perRequest: [[], []]).isEmpty)
        #expect(BackgroundTasks.endedLabel(2, failed: 0, open: false) == "완료 2 ›")
        #expect(BackgroundTasks.endedLabel(3, failed: 1, open: true) == "완료 3 · 1개 실패 ▾")
    }

    @Test func fillsDetailFields() throws {
        let t = BackgroundTasks.build(try kinds([
            (#"{"type":"system","subtype":"task_started","task_id":"a1d","tool_use_id":"toolu_2","description":"발송로그 조사","task_type":"local_agent","is_backgrounded":true}"#, 1),
            (#"{"type":"system","subtype":"task_notification","task_id":"a1d","tool_use_id":"toolu_2","status":"completed","description":"발송로그 조사","summary":"3건 찾음"}"#, 2),
        ]), requestRunning: true)
        #expect(t.count == 1)
        #expect(t[0].type == "local_agent" && t[0].agent && t[0].detail == "발송로그 조사" && t[0].toolUseId == "toolu_2")
        #expect(t[0].status == .completed && t[0].summary == "3건 찾음" && !t[0].ambient)
        #expect(t[0].kindLabel == "서브에이전트" && t[0].statusLabel == "완료")
    }

    @Test func stoppedAndFailedFromNotification() throws {
        for (raw, st, label) in [("stopped", BackgroundTask.Status.stopped, "중단됨"), ("failed", .failed, "실패")] {
            let t = BackgroundTasks.build(try kinds([
                (#"{"type":"system","subtype":"task_started","task_id":"b","description":"sleep","task_type":"local_bash"}"#, 1),
                (#"{"type":"system","subtype":"task_notification","task_id":"b","status":"\#(raw)"}"#, 2),
                (#"{"type":"system","subtype":"task_updated","task_id":"b","patch":{"status":"completed"}}"#, 3), // 뒤늦은 갱신이 덮지 않는다
            ]), requestRunning: true)
            #expect(t[0].status == st && t[0].statusLabel == label && !t[0].running)
        }
        let u = try parse(#"{"type":"system","subtype":"task_updated","task_id":"b","patch":{"status":"killed"}}"#)
        #expect(u.map(\.kind) == [.bgEnd(id: "b", status: .stopped)])
        #expect(BackgroundTask(id: "x", name: "", agent: false, startedAt: 0, type: "local_bash").kindLabel == "명령")
        #expect(BackgroundTask(id: "x", name: "", agent: false, startedAt: 0, type: "monitor_ws").kindLabel == "기타")
        // 서브에이전트는 get_task_output 이 거절하므로 출력 읽기 대상이 아니다
        #expect(BackgroundTask(id: "x", name: "", agent: true, startedAt: 0, type: "local_agent").outputReadable == false)
        #expect(BackgroundTask(id: "x", name: "", agent: true, startedAt: 0).outputReadable == false)
        #expect(BackgroundTask(id: "x", name: "", agent: false, startedAt: 0, type: "local_bash").outputReadable)
    }

    @Test func ambientTaskStaysListed() throws {
        let t = BackgroundTasks.build(try kinds([
            (#"{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"syn","task_type":"monitor_ws","description":"live updates","ambient":true}]}"#, 1),
        ]), requestRunning: true)
        #expect(t.count == 1 && t[0].ambient && t[0].running && t[0].type == "monitor_ws" && t[0].detail == "live updates")
    }

    @Test func mainTaskDoneOnlyForMainAgent() throws {
        let main = try parse(#"{"type":"system","subtype":"task_notification","task_id":"a1d","tool_use_id":"u","status":"failed","description":"조사"}"#)
        #expect(main.map(\.kind).contains(.mainTaskDone(id: "a1d", name: "조사", status: .failed)))
        let sub = try parse(#"{"type":"system","subtype":"task_notification","task_id":"bm4","tool_use_id":"u","status":"completed","owned_by_subagent":true}"#)
        #expect(!sub.contains { if case .mainTaskDone = $0.kind { true } else { false } })
        #expect(sub.map(\.kind).contains(.bgEnd(id: "bm4")))
    }

    @Test func answerDone() throws {
        #expect(try parse(#"{"type":"rooms_answer_done"}"#).map(\.kind) == [.answerDone])
    }

    @Test func noticeTextByStatus() {
        #expect(BackgroundTasks.noticeText(name: "빌드", status: .completed) == "백그라운드 작업 완료 · 빌드")
        #expect(BackgroundTasks.noticeText(name: "빌드", status: .stopped) == "백그라운드 작업 중단됨 · 빌드")
        #expect(BackgroundTasks.noticeText(name: "빌드", status: .failed) == "백그라운드 작업 실패 · 빌드")
        #expect(BackgroundTasks.noticeText(name: "", status: .completed) == "백그라운드 작업 완료")
    }

    @Test func fullDetailFromToolInput() throws {
        let events = try kinds([
            (#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u1","name":"Bash","input":{"command":"npm test","run_in_background":true}}]}}"#, 1),
            (#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u2","name":"Agent","input":{"description":"조사","prompt":"로그를 찾아줘"}}]}}"#, 2),
        ])
        func task(_ uid: String?, _ detail: String) -> BackgroundTask { .init(id: "t", name: "n", agent: false, startedAt: 0, detail: detail, toolUseId: uid) }
        #expect(BackgroundTasks.fullDetail(task("u1", "설명"), events: events) == "npm test")
        #expect(BackgroundTasks.fullDetail(task("u2", "설명"), events: events) == "로그를 찾아줘")
        #expect(BackgroundTasks.fullDetail(task("none", "설명"), events: events) == "설명")
        #expect(BackgroundTasks.fullDetail(task(nil, "설명"), events: events) == "설명")
    }

    @Test func elapsedFromStartToEnd() throws {
        let t = BackgroundTasks.build(try kinds(shell), requestRunning: true)
        #expect(t[0].endedAt == 9000)
        #expect(t[0].elapsedText(now: 99_000) == "8초") // 시작 1001 ~ 끝 9000
        let run = BackgroundTasks.build(try kinds(Array(shell[0..<2])), requestRunning: true)
        #expect(run[0].elapsedText(now: 66_001) == "1분 5초")
        let forced = BackgroundTasks.build(try kinds(Array(shell[0..<2])), requestRunning: false)
        #expect(forced[0].elapsedText(now: 99_000) == nil)
    }
}

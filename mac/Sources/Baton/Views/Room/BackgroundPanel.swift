import SwiftUI

/// 오른쪽 패널 맨 아래 고정 칸 "백그라운드 작업": "실행 중 n" 아래 돌고 있는 작업 줄(▸ 이름 · 지난 시간 · ■), 맨 아래 "완료 n · m개 실패 ›".
/// 줄을 누르면 그 줄 아래로 명령·출력을 펼친다(여러 개 동시, 작업 id 기준). 작업이 없으면 칸을 숨긴다
struct BackgroundPanel: View {
    let model: RoomModel
    @Local private var endedOpen = false
    @Local private var expanded = Set<String>()

    private var tasks: [BackgroundTask] { model.background }

    var body: some View {
        let running = tasks.filter(\.running)
        let ended = tasks.filter { !$0.running }
        if !tasks.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Rectangle().fill(Theme.line).frame(height: 1)
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("실행 중 \(running.count)").typo(.captionStrong).foregroundStyle(Theme.sub)
                        ForEach(running) { row($0) }
                        if !ended.isEmpty {
                            endedHeader(ended)
                            if endedOpen { ForEach(ended) { row($0) } }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                }
                .frame(maxHeight: 320)
                .fixedSize(horizontal: false, vertical: true)
            }
            .background(Theme.panel)
        }
    }

    private func endedHeader(_ ended: [BackgroundTask]) -> some View {
        let p = BackgroundTasks.endedParts(ended.count, failed: ended.filter { $0.status == .failed }.count, open: endedOpen)
        return Button { endedOpen.toggle() } label: {
            (Text(p.head) + Text(p.failed.map { " · \($0)" } ?? "").foregroundColor(Theme.dangerText) + Text(" \(p.tail)"))
                .typo(.caption).foregroundStyle(Theme.sub)
                .frame(height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// 한 줄 + 펼친 내용. 끝난 작업은 이름을 흐리게, 실패는 위험색
    private func row(_ t: BackgroundTask) -> some View {
        let open = expanded.contains(t.id)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Button {
                    if open { expanded.remove(t.id) } else { expanded.insert(t.id) }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Theme.sub).frame(width: 10)
                        Text(t.title).typo(.ui).foregroundStyle(t.running ? Theme.text : t.status == .failed ? Theme.dangerText : Theme.sub)
                            .lineLimit(1).truncationMode(.tail).help(t.title)
                        Spacer(minLength: 4)
                        if t.running {
                            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                                Text(RunProgress.elapsedText(Int(ctx.date.timeIntervalSince1970 - t.startedAt / 1000)))
                                    .typo(.caption).foregroundStyle(Theme.sub).lineLimit(1).fixedSize()
                            }
                        }
                    }
                    .frame(height: 24).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "펼침" : "접힘")
                if t.running, model.canStop(t) {
                    if model.stopping.contains(t.id) {
                        ProgressView().controlSize(.mini).frame(width: 16, height: 16)
                    } else {
                        Button { model.stopTask(t) } label: {
                            Image(systemName: "stop.fill").font(.system(size: 9)).foregroundStyle(Theme.dangerText)
                                .frame(width: 20, height: 20).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).help("중단").accessibilityLabel("\(t.title) 중단")
                    }
                }
            }
            if open { TaskDetailView(model: model, task: t) }
        }
    }
}

/// 펼친 내용: 명령·지시문(고정폭), 구분선, 출력. 셸 작업이 진행 중이면 펼쳐 둔 동안 2초마다 출력을 다시 읽는다
private struct TaskDetailView: View {
    let model: RoomModel
    let task: BackgroundTask

    private enum Output: Equatable {
        case loading
        case text(String, truncated: Bool)
        /// 실행 중인 맥이 아니라 못 읽는다
        case notRunning
        case failed(String)
    }

    @Local private var output = Output.loading
    @Local private var detail = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !detail.isEmpty {
                ScrollView {
                    Text(detail).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text)
                        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(10)
                }
                .frame(maxHeight: 90)
                .fixedSize(horizontal: false, vertical: true)
                Rectangle().fill(Theme.line).frame(height: 1)
            }
            if task.running, !task.outputReadable {
                note("서브에이전트는 중간 출력을 읽을 수 없어요")
            } else if task.running {
                running
            } else if let s = task.summary, !s.isEmpty {
                MonoTextView(text: s).frame(height: 120)
            } else {
                note("출력은 실행 중에만 볼 수 있어요")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .boxed()
        .task {
            detail = model.taskDetail(task)
        }
        .task(id: task.running && task.outputReadable) {
            guard task.running, task.outputReadable else { return }
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    @ViewBuilder private var running: some View {
        switch output {
        case .loading: note("불러오는 중…")
        case .notRunning: note("실행 중인 맥에서만 읽을 수 있어요")
        case .failed(let msg): note(msg)
        case .text(let s, let truncated):
            if s.isEmpty { note("아직 출력이 없어요") } else {
                VStack(alignment: .leading, spacing: 0) {
                    MonoTextView(text: s).frame(height: 160)
                    if truncated { Text("앞부분만 보여요").typo(.caption).foregroundStyle(Theme.sub).padding(.horizontal, 10).padding(.bottom, 8) }
                }
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).typo(.caption).foregroundStyle(Theme.sub).frame(maxWidth: .infinity, alignment: .leading).padding(10)
    }

    /// 다시 읽는 동안 이전 출력은 그대로 둔다(깜빡임 방지)
    private func load() async {
        switch await model.taskOutput(task) {
        case .success(let r): output = .text(r.text, truncated: r.truncated)
        case .failure(let e):
            if case .remote("NOT_RUNNING") = e { output = .notRunning } else { output = .failed(AppModel.message(e)) }
        }
    }
}

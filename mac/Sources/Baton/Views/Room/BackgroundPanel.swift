import SwiftUI

/// 오른쪽 패널 맨 아래 고정 칸 "백그라운드 작업": 돌고 있는 작업(이름·지난 시간·진행 표시·[중단])과 "종료됨 n개 ▸". 작업이 없으면 칸을 숨긴다.
/// 줄을 누르면 상세 시트
struct BackgroundPanel: View {
    let model: RoomModel
    @Local private var endedOpen = false
    @Local private var detail: BackgroundTask?

    private var tasks: [BackgroundTask] { model.background }

    var body: some View {
        let running = tasks.filter(\.running)
        let ended = tasks.filter { !$0.running }
        if !tasks.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Rectangle().fill(Theme.line).frame(height: 1)
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("백그라운드 작업").typo(.captionStrong).foregroundStyle(Theme.sub)
                        if !running.isEmpty {
                            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                                VStack(alignment: .leading, spacing: 4) { ForEach(running) { runningRow($0, now: ctx.date) } }
                            }
                        }
                        if !ended.isEmpty {
                            Button { endedOpen.toggle() } label: {
                                Text(BackgroundTasks.endedLabel(ended.count, open: endedOpen)).typo(.caption).foregroundStyle(Theme.sub)
                                    .frame(height: 24).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            if endedOpen { ForEach(ended) { endedRow($0) } }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                }
                .frame(maxHeight: 180)
                .fixedSize(horizontal: false, vertical: true)
            }
            .background(Theme.panel)
            .sheet(item: $detail) { BackgroundTaskSheet(model: model, task: $0) }
        }
    }

    private func runningRow(_ t: BackgroundTask, now: Date) -> some View {
        let sec = Int(now.timeIntervalSince1970 - t.startedAt / 1000)
        return HStack(spacing: 8) {
            Button { detail = t } label: {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.mini).frame(width: 14)
                    Text(t.title).typo(.ui).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail).help(t.title)
                    Spacer(minLength: 4)
                    Text(RunProgress.elapsedText(sec)).typo(.caption).foregroundStyle(Theme.sub).lineLimit(1).fixedSize()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if model.canStop(t) {
                if model.stopping.contains(t.id) {
                    Text("멈추는 중…").typo(.caption).foregroundStyle(Theme.sub).fixedSize()
                } else {
                    Button("중단") { model.stopTask(t) }.buttonStyle(.baton(.danger, .small))
                }
            }
        }
        .frame(height: 24)
    }

    private func endedRow(_ t: BackgroundTask) -> some View {
        Button { detail = t } label: {
            HStack(spacing: 8) {
                Image(systemName: "checkmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.sub).frame(width: 14)
                Text(t.title).typo(.ui).foregroundStyle(Theme.sub).lineLimit(1).truncationMode(.tail).help(t.title)
                Spacer(minLength: 0)
            }
            .frame(height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

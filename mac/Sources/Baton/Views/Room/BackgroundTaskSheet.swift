import SwiftUI

/// 백그라운드 작업 상세 시트: 이름 · 종류 · 상태 · 지난 시간 · 전체 설명 · 출력. 방 사람 모두 열 수 있다
struct BackgroundTaskSheet: View {
    let model: RoomModel
    /// 열 때의 작업. 상태는 model.background 에서 다시 찾아 따라간다
    let task: BackgroundTask
    @Environment(\.dismiss) private var dismiss

    private enum Output: Equatable {
        case loading
        case text(String, truncated: Bool)
        /// 실행이 끝났거나 실행 중인 맥이 아니라 못 읽는다
        case notRunning
        case failed(String)
    }

    @Local private var output = Output.loading
    @Local private var detail = ""

    private var live: BackgroundTask { model.background.first { $0.id == task.id && $0.requestId == task.requestId } ?? task }

    var body: some View {
        let t = live
        VStack(alignment: .leading, spacing: 12) {
            Text(t.title).typo(.heading).foregroundStyle(Theme.text).lineLimit(2).truncationMode(.tail)
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let parts = [t.kindLabel, t.statusLabel, t.elapsedText(now: ctx.date.timeIntervalSince1970 * 1000)].compactMap { $0 }
                Text(parts.joined(separator: " · ")).typo(.caption).foregroundStyle(Theme.sub)
            }
            if !detail.isEmpty {
                section("설명") {
                    ScrollView {
                        Text(detail).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text)
                            .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(12)
                    }
                    .frame(maxHeight: 110)
                    .fixedSize(horizontal: false, vertical: true)
                    .boxed()
                }
            }
            section("출력") { outputBox(t) }
            HStack(spacing: 8) {
                if t.running, model.canStop(t) {
                    if model.stopping.contains(t.id) {
                        Text("멈추는 중…").typo(.ui).foregroundStyle(Theme.sub)
                    } else {
                        Button("중단") { model.stopTask(t) }.buttonStyle(.baton(.danger, .regular))
                    }
                }
                Spacer()
                if t.running, t.outputReadable { Button("새로고침") { Task { await load(t) } }.buttonStyle(.baton(.soft, .regular)) }
                Button("닫기") { dismiss() }
                    .buttonStyle(.baton(.secondary, .regular))
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.top, 4)
        }
        .padding(24)
        .frame(width: 560)
        .background(Theme.bg)
        .trackSheet(.confirm) // 읽기만 하지만, 열려 있는 동안 승인 창이 위에 겹치지 않게 띠로 알린다
        .task {
            detail = model.taskDetail(task)
            if task.running, task.outputReadable { await load(task) }
        }
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).typo(.captionStrong).foregroundStyle(Theme.sub)
            content()
        }
    }

    /// 진행 중이면 읽어 온 출력, 끝났으면 알림의 요약
    @ViewBuilder private func outputBox(_ t: BackgroundTask) -> some View {
        if t.running, !t.outputReadable {
            note("서브에이전트는 중간 출력을 읽을 수 없어요. 진행은 답 안의 서브에이전트 카드에서 볼 수 있어요")
        } else if t.running {
            switch output {
            case .loading: note("불러오는 중…")
            case .notRunning: note("실행 중인 맥에서만 읽을 수 있어요")
            case .failed(let msg): note(msg)
            case .text(let s, let truncated):
                if s.isEmpty { note("아직 출력이 없어요") } else {
                    VStack(alignment: .leading, spacing: 4) {
                        MonoTextView(text: s).frame(height: 220).boxed()
                        if truncated { Text("앞부분만 보여요").typo(.caption).foregroundStyle(Theme.sub) }
                    }
                }
            }
        } else if let s = t.summary, !s.isEmpty {
            MonoTextView(text: s).frame(height: 160).boxed()
        } else {
            note("출력은 실행 중에만 볼 수 있어요")
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).typo(.ui).foregroundStyle(Theme.sub)
            .frame(maxWidth: .infinity, alignment: .leading).padding(12).boxed()
    }

    private func load(_ t: BackgroundTask) async {
        output = .loading
        switch await model.taskOutput(t) {
        case .success(let r): output = .text(r.text, truncated: r.truncated)
        case .failure(let e):
            if case .remote("NOT_RUNNING") = e { output = .notRunning } else { output = .failed(AppModel.message(e)) }
        }
    }
}

import SwiftUI

/// 5시간·주간 사용량 막대 + 마지막 확인 시각
struct UsageBars: View {
    let usage: UsageState?
    /// 방 머리줄용: 가로 두 칸, 마지막 확인 시각 없음
    var compact = false
    /// 새로고침 버튼(없으면 안 보임)
    var onRefresh: (() async -> Void)? = nil
    @Local private var refreshing = false

    var body: some View {
        let rows: [(UsageKind, UsageWindow)] = [(.fiveHour, usage?.fiveHour), (.sevenDay, usage?.sevenDay)].compactMap { k, w in w.map { (k, $0) } }
        if rows.isEmpty {
            HStack(spacing: 4) {
                Text("사용량을 아직 읽지 못했어요").typo(.caption).foregroundStyle(Theme.sub)
                refreshButton
            }
        } else if compact {
            HStack(spacing: 16) {
                ForEach(rows, id: \.0) { kind, w in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(Format.usageLabel(kind, w)).typo(.caption).foregroundStyle(Theme.text).lineLimit(1)
                        Bar(fraction: w.utilization, warn: Format.usageWarn(w))
                    }
                    .frame(width: 172, alignment: .leading)
                }
                refreshButton.padding(.leading, -8)
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(rows, id: \.0) { kind, w in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(Format.usageLabel(kind, w)).typo(.caption).foregroundStyle(Theme.text).lineLimit(1)
                        Bar(fraction: w.utilization, warn: Format.usageWarn(w))
                    }
                }
                HStack(spacing: 4) {
                    if let at = usage?.updatedAt {
                        Text(Format.usageChecked(at)).typo(.caption).foregroundStyle(Theme.sub)
                    }
                    refreshButton
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder private var refreshButton: some View {
        if let onRefresh {
            Button {
                guard !refreshing else { return }
                refreshing = true
                Task { await onRefresh(); refreshing = false }
            } label: {
                Group {
                    if refreshing { ProgressView().controlSize(.mini) }
                    else { Image(systemName: "arrow.clockwise").font(.system(size: 12, weight: .semibold)) }
                }
                .frame(width: 20, height: 20)
                .foregroundStyle(Theme.sub)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(refreshing)
            .help("사용량을 지금 다시 읽어요")
            .accessibilityLabel("사용량 새로고침")
        }
    }

    struct Bar: View {
        let fraction: Double
        let warn: Bool

        var body: some View {
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(Theme.usageTrack)
                    Capsule().fill(warn ? Theme.warn : Theme.accent)
                        .frame(width: g.size.width * min(1, max(0, fraction)))
                }
            }
            .frame(height: 6)
        }
    }
}

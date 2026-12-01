import SwiftUI

/// 사람 메시지. 내 것은 오른쪽 진녹 상자, 남의 것은 왼쪽 카드 상자 + 위에 사람별 이름 색. 같은 사람 연속이면 이름·아바타 생략(CH2)
struct HumanMessageView: View {
    let model: RoomModel
    let m: ChatMessage
    let continuing: Bool
    /// 이 말풍선 아래에 상태 줄을 붙일 요청(한 답에 묶인 질문들 중 마지막 말풍선에만, 상태는 부모 요청 것). nil 이면 안 붙인다
    let meta: ChatMessage?
    @Environment(\.chatWidth) private var chatWidth

    private var mine: Bool { m.userId == model.me }
    private var idx: Int { Format.personIndex(m.userId ?? 0) }
    private var avatarFill: Color { mine ? Theme.mine : Theme.personText[idx] }
    private var avatarText: Color { mine ? Theme.onMine : Theme.onPerson }

    var body: some View {
        if mine { mineBody } else { otherBody }
    }

    private var time: some View { Text(Format.formatTime(m.createdAt)).typo(.caption).foregroundStyle(Theme.sub) }

    private var bubbleLimit: CGFloat { max(240, chatWidth * 0.78 - 90) }

    /// 채팅 고르기 조각(줄을 넘어 이어 고른다). 내 상자는 진녹 바탕이라 글·링크 색을 바탕에 맞춘다
    private var bubbleText: some View {
        SelectableText(text: MarkdownStyle.ns(SharedMention.linked(AttributedString(m.body)), size: 15, weight: .regular, color: mine ? Theme.onMine : Theme.text, lineSpacing: 5),
                       hug: true, linkColor: mine ? Theme.onMine : Theme.accentText)
            .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var avatar: some View {
        Text(Format.initial(m.userName))
            .font(Fonts.font(14, .bold)).foregroundStyle(avatarText)
            .frame(width: 32, height: 32).background(Circle().fill(avatarFill))
            .accessibilityHidden(true)
    }

    private var mineBody: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack(alignment: .bottom, spacing: 8) {
                time
                MaxWidth(limit: bubbleLimit) {
                    bubbleText.background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.mine))
                }
                if continuing { Color.clear.frame(width: 32, height: 1) } else { avatar }
            }
            if let meta { RequestMeta(model: model, m: meta, mine: meta.userId == model.me).padding(.trailing, 40) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    /// 남의 말도 오른쪽(왼쪽은 Claude 만). 이름·사람별 색·카드 상자로 내 말과 구분한다
    private var otherBody: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .trailing, spacing: 4) {
                    if !continuing {
                        Text(m.userName ?? "알 수 없음").typo(.uiStrong).foregroundStyle(Theme.personText[idx]).lineLimit(1)
                    }
                    HStack(alignment: .bottom, spacing: 8) {
                        time
                        MaxWidth(limit: bubbleLimit) { bubbleText.boxed() }
                    }
                }
                if continuing { Color.clear.frame(width: 32, height: 1) } else { avatar }
            }
            if let meta { RequestMeta(model: model, m: meta, mine: meta.userId == model.me).padding(.trailing, 40) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// 요청 상태 줄: 상태 칩 · 실패 사유 · [지금 보내기] · [중단] · [다시 보내기] · 승인 대기
struct RequestMeta: View {
    let model: RoomModel
    let m: ChatMessage
    let mine: Bool

    var body: some View {
        // 첫 답은 끝났고 백그라운드 작업만 도는 중: 칩·[중단] 없이 끝난 요청처럼 둔다(작업별 중단은 백그라운드 칸에서)
        let answered = m.status == "running" && m.answeredAt != nil
        HStack(spacing: 8) {
            if !answered { StatusBadge(status: m.status) }
            if (m.status == "failed" || m.status == "held"), let err = m.error {
                let text = Format.failText(err)
                Text(text).typo(.ui).foregroundStyle(Theme.dangerText).lineLimit(1).truncationMode(.tail).help(text)
            }
            if m.status == "queued", mine, !m.body.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/"), model.hasRunningRequest {
                Button("지금 보내기") { model.inject(m.id) }.buttonStyle(.baton(.soft, .small)).help("실행 중인 Claude 가 다음 단계에서 읽고 같은 답에 반영해요")
            }
            if ["queued", "running", "held"].contains(m.status), !answered, mine || model.isOwner {
                Button("중단") { model.cancel(m.id) }.buttonStyle(.baton(.danger, .small)).help(m.status == "queued" ? "대기 취소" : "")
            }
            if ["failed", "held", "cancelled"].contains(m.status), mine {
                Button("다시 보내기") { model.retry(m.id) }.buttonStyle(.baton(.soft, .small))
            }
            if m.status == "running", let ap = model.approvals[m.id] {
                let text = ap.toolName == QuestionForm.toolName ? "\(ap.userName) 님 답 기다리는 중 · Claude 질문" : "\(ap.userName) 님 승인 기다리는 중 · \(ToolText.label(ap.toolName))"
                Text(text).typo(.uiStrong).foregroundStyle(Theme.warnText).lineLimit(1).truncationMode(.tail).help(text)
            }
        }
    }
}

struct StatusBadge: View {
    let status: String

    private var colors: (bg: Color, fg: Color) {
        switch status {
        case "running": (Theme.accentSoft, Theme.accentText)
        case "done": (Theme.successText.opacity(0.14), Theme.successText)
        case "failed": (Theme.dangerText.opacity(0.14), Theme.dangerText)
        case "held": (Theme.warnText.opacity(0.16), Theme.warnText)
        default: (Theme.card, Theme.sub)
        }
    }

    var body: some View {
        Text(Format.statusText[status] ?? status)
            .typo(.captionStrong).foregroundStyle(colors.fg)
            .padding(.horizontal, 8).frame(height: 20)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(colors.bg))
    }
}

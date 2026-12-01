import Foundation

extension AppModel {
    /// run.approval 알림과, 끝난 요청의 대기 표시 지우기
    func trackApproval(type: String?, roomId: Int, _ p: JSON) {
        switch type {
        case "run.approval":
            guard let rid = p["requestId"]?.int else { return }
            if p["state"]?.string == "pending" {
                roomApprovals[roomId, default: [:]][rid] = ApprovalWait(userName: p["userName"]?.string ?? "", toolName: p["toolName"]?.string ?? "")
            } else if roomApprovals[roomId]?[rid] != nil { // 없는 항목을 지워도 사전 첨자 쓰기는 화면에 알린다
                roomApprovals[roomId]?[rid] = nil
            }
        case "message.new", "message.update":
            if let m = p["message"], m["kind"]?.string == "claude_request", m["status"]?.string != "running", let id = m["id"]?.int,
               roomApprovals[roomId]?[id] != nil {
                roomApprovals[roomId]?[id] = nil
            }
        default:
            break
        }
    }

    func sheetOpened(_ kind: SheetKind) { activeSheet = kind }

    /// 시트가 닫히면 기다리던 승인 창을 띄운다
    func sheetClosed(_ kind: SheetKind) {
        guard activeSheet == kind else { return }
        activeSheet = .none
        approvalPresenter.sync(self)
    }

    /// 읽기만 하는 시트를 닫는다(승인 요청이 왔을 때)
    func closeReadOnlySheet() {
        switch activeSheet {
        case .update: showUpdateDetail = false
        default: break
        }
    }

    /// 질문 카드의 [제출](answers: 질문 문구 → 답 글)·[건너뛰기](nil)
    func answerQuestion(_ r: ApprovalRequest, answers: [String: String]?) {
        questions.removeAll { $0.id == r.id }
        var args: [String: JSON] = ["id": .string(r.id), "decision": .string(answers == nil ? "deny" : "allow")]
        if let answers { args["answers"] = .object(answers.mapValues { .string($0) }) }
        Task { _ = try? await call("answerApproval", .object(args), toast: false) }
    }

    /// 승인 시트의 [허용]·[거부]
    func answerApproval(_ r: ApprovalRequest, allow: Bool) {
        approvals.removeAll { $0.id == r.id }
        approvalPresenter.sync(self)
        Task { _ = try? await call("answerApproval", .object(["id": .string(r.id), "decision": .string(allow ? "allow" : "deny")]), toast: false) }
    }
}

import Foundation

extension AppModel {
    private static let roomCacheLimit = 6

    /// 지금 그 방 화면이 떠 있는지
    func isShowing(_ id: Int) -> Bool { (roomModels.first { $0.roomId == id }?.shownViews ?? 0) > 0 }

    /// 방 화면이 쓸 모델: 기억한 게 있으면 그것, 없으면 새로 만들어 기억한다.
    /// 다시 들어올 때만 탭·stick 을 맞춘다. 이미 떠 있는 방이면(토스트·⌘\ 로 상위 화면이 다시 그려져 RoomView 가 다시 만들어질 때) 건드리지 않는다
    func roomModel(_ id: Int, tab: String) -> RoomModel {
        if let i = roomModels.firstIndex(where: { $0.roomId == id }) {
            let m = roomModels[i]
            guard m.shownViews == 0 else { return m }
            roomModels.remove(at: i)
            m.tab = tab
            m.stick = true // 화면이 맨 위에서 시작하는 순간 이전 기록을 더 부르지 않게(맨 아래로 갈 것)
            roomModels.insert(m, at: 0)
            return m
        }
        let m = RoomModel(roomId: id, app: self, tab: tab)
        if let d = drafts.removeValue(forKey: id) { m.composer.setText(d) }
        roomModels.insert(m, at: 0)
        if roomModels.count > Self.roomCacheLimit {
            let old = roomModels.removeLast()
            if !old.composer.text.isEmpty { drafts[old.roomId] = old.composer.text }
        }
        return m
    }

    /// 나간·삭제된 방은 기억에서 지운다
    func forgetRoom(_ id: Int) {
        roomModels.removeAll { $0.roomId == id }
        drafts[id] = nil
        sideChats.removeValue(forKey: id)?.discard()
    }

    func openRoom(_ id: Int) {
        screen = .room(id: id, tab: "repos", preview: nil)
    }

    // MARK: 방 목록

    /// 방 목록을 다시 읽는다. 100ms 안에 여러 번 불려도(알림·화면 동작이 겹친다) 한 번만 읽는다
    func reloadRooms() {
        roomsReload?.cancel()
        roomsReload = Task {
            try? await Task.sleep(for: .milliseconds(100))
            guard !Task.isCancelled else { return }
            await readRooms()
        }
    }

    private func readRooms() async {
        roomsReadSeq += 1
        let seq = roomsReadSeq
        let j = try? await call("listRooms")
        guard seq == roomsReadSeq else { return } // 더 나중에 시작한 읽기가 있으면 이 응답(옛 목록)은 버린다
        if let j {
            roomList = j
            roomListFailed = false
            // 승인 시트 부제가 쓰는 이름. 통째로 한 번 대입한다
            var names = roomNames
            for r in j["rooms"]?.array ?? [] {
                if let id = r["id"]?.int, let name = r["name"]?.string { names[id] = name }
            }
            roomNames = names
        } else {
            roomListFailed = true
        }
        roomsStamp += 1
        roomsLoaded = true
    }

    /// 로그아웃하면 이전 사용자의 방 목록을 비운다(진행 중인 읽기 응답도 버린다)
    func clearRooms() {
        roomsReload?.cancel()
        roomsReadSeq += 1
        roomList = nil
        roomListFailed = false
        roomNames = [:]
        roomsLoaded = false
    }
}

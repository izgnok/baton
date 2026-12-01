/// 채팅이 새 내용을 따라 맨 아래로 갈지 정한다
public enum ChatFollow {
    /// 방금 열었거나 내가 보냈을 때(stick), 또는 이미 맨 아래를 보고 있을 때만 따라간다. 위로 올려 읽는 중이면 그대로 둔다
    public static func shouldFollow(stick: Bool, atBottom: Bool) -> Bool { stick || atBottom }

    /// 사용자가 위로 스크롤했는지: 위에서 잰 스크롤 위치가 줄었고 내용 높이는 줄지 않았을 때.
    /// 내용이 줄어 위치가 밀린 것(높이 짐작이 실제로 바뀜)·내용이 늘어난 것은 위치가 줄지 않으므로 걸리지 않는다
    public static func scrolledUp(offset: Double, previousOffset: Double, contentHeight: Double, previousContentHeight: Double) -> Bool {
        offset < previousOffset - 2 && contentHeight >= previousContentHeight
    }

    /// 읽는 중: 사용자가 위로 스크롤했고 맨 아래 줄(위쪽 y, 채팅 칸 기준)이 화면 아래로 충분히 벗어나 있을 때
    public static func isReading(scrolledUp: Bool, bottomY: Double, viewportHeight: Double) -> Bool {
        scrolledUp && bottomY > viewportHeight + 40
    }
}

/// 요청 메시지 상태 순서·되돌림 판정
public enum RequestStatus {
    /// queued < running < 나머지(끝난 상태)
    public static func rank(_ status: String) -> Int {
        switch status {
        case "queued": 0
        case "running": 1
        default: 2
        }
    }

    /// 방을 읽는 동안 도착해 쌓아 둔 알림이 이미 가진 값보다 오래된 상태면 버린다.
    /// 이미 쌓인 알림이 바꾼 값(existingFromBuffer)과의 비교는 도착 순서대로이므로 버리지 않는다(대기로 되돌아감 포함)
    public static func isStale(incoming: String, existing: String, existingFromBuffer: Bool) -> Bool {
        !existingFromBuffer && rank(incoming) < rank(existing)
    }

    /// [다시 보내기]: 실패·중단·보류 요청이 대기로 돌아갔다. 서버가 옛 이벤트와 답 끝남을 지우므로 맥도 그 요청의 이벤트를 지운다
    public static func isRetry(old: String, new: String) -> Bool {
        new == "queued" && (old == "failed" || old == "cancelled" || old == "held")
    }
}

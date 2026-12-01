import Testing
@testable import BatonKit

@Suite struct ChatFollowTests {
    @Test func followsOnlyAtBottomOrWhenSticking() {
        #expect(ChatFollow.shouldFollow(stick: false, atBottom: true))
        #expect(!ChatFollow.shouldFollow(stick: false, atBottom: false)) // 위로 올려 읽는 중
        #expect(ChatFollow.shouldFollow(stick: true, atBottom: false)) // 방금 열었거나 내가 보냄
        #expect(ChatFollow.shouldFollow(stick: true, atBottom: true))
    }

    @Test func scrolledUpIgnoresContentChanges() {
        #expect(ChatFollow.scrolledUp(offset: 900, previousOffset: 1000, contentHeight: 3000, previousContentHeight: 3000)) // 스크롤바를 끌어 올림
        #expect(ChatFollow.scrolledUp(offset: 900, previousOffset: 1000, contentHeight: 3100, previousContentHeight: 3000))
        #expect(!ChatFollow.scrolledUp(offset: 1000, previousOffset: 1000, contentHeight: 3200, previousContentHeight: 3000)) // 내용만 늘어남
        #expect(!ChatFollow.scrolledUp(offset: 900, previousOffset: 1000, contentHeight: 2900, previousContentHeight: 3000)) // 내용이 줄어 밀림
        #expect(!ChatFollow.scrolledUp(offset: 999, previousOffset: 1000, contentHeight: 3000, previousContentHeight: 3000)) // 아주 작은 흔들림
        #expect(!ChatFollow.scrolledUp(offset: 1100, previousOffset: 1000, contentHeight: 3000, previousContentHeight: 3000)) // 아래로
    }

    @Test func readingNeedsScrollAndDistance() {
        #expect(ChatFollow.isReading(scrolledUp: true, bottomY: 1500, viewportHeight: 700))
        #expect(!ChatFollow.isReading(scrolledUp: true, bottomY: 720, viewportHeight: 700)) // 맨 아래 줄이 거의 보임
        #expect(!ChatFollow.isReading(scrolledUp: false, bottomY: 5000, viewportHeight: 700)) // 내용이 늘어난 것뿐
    }
}

@Suite struct RequestStatusTests {
    @Test func rankOrder() {
        #expect(RequestStatus.rank("queued") < RequestStatus.rank("running"))
        #expect(RequestStatus.rank("running") < RequestStatus.rank("done"))
        #expect(RequestStatus.rank("failed") == RequestStatus.rank("done"))
    }

    @Test func staleOnlyAgainstReadValue() {
        // 읽은 값(running)보다 오래된 queued 알림은 버린다
        #expect(RequestStatus.isStale(incoming: "queued", existing: "running", existingFromBuffer: false))
        // 쌓인 알림끼리는 도착 순서대로: 넣기 실패·재시도로 대기로 되돌아간 알림을 버리지 않는다
        #expect(!RequestStatus.isStale(incoming: "queued", existing: "running", existingFromBuffer: true))
        #expect(!RequestStatus.isStale(incoming: "queued", existing: "failed", existingFromBuffer: true))
        #expect(!RequestStatus.isStale(incoming: "done", existing: "queued", existingFromBuffer: false))
    }

    @Test func retryDetection() {
        for old in ["failed", "cancelled", "held"] { #expect(RequestStatus.isRetry(old: old, new: "queued")) }
        #expect(!RequestStatus.isRetry(old: "running", new: "queued")) // 넣기 실패로 대기 복귀: 이벤트를 지우지 않는다
        #expect(!RequestStatus.isRetry(old: "queued", new: "queued"))
        #expect(!RequestStatus.isRetry(old: "failed", new: "running"))
    }
}

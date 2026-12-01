import Foundation
import Testing
@testable import BatonKit

@Suite struct SelectionTextTests {
    private let order = ["a": 0, "b": 1, "c": 2]
    private func idx(_ r: String) -> Int? { order[r] }

    @Test func ordersByRowThenPath() {
        let a0 = SelKey(row: "a", path: [0]), a01 = SelKey(row: "a", path: [0, 1]), a1 = SelKey(row: "a", path: [1]), b = SelKey(row: "b")
        #expect(SelectionText.less(a0, a01, rowIndex: idx))
        #expect(SelectionText.less(a01, a1, rowIndex: idx))
        #expect(SelectionText.less(a1, b, rowIndex: idx))
        #expect(!SelectionText.less(b, a0, rowIndex: idx))
    }

    @Test func orderedSwapsBackwardDrag() {
        let p = SelPoint(SelKey(row: "c"), 2), q = SelPoint(SelKey(row: "a"), 5)
        let o = SelectionText.ordered(p, q, rowIndex: idx)
        #expect(o.start == q && o.end == p)
        let same = SelectionText.ordered(SelPoint(SelKey(row: "a"), 7), SelPoint(SelKey(row: "a"), 3), rowIndex: idx)
        #expect(same.start.offset == 3 && same.end.offset == 7)
    }

    @Test func rangeCoversMiddleFullyAndEndsPartly() {
        let s = SelPoint(SelKey(row: "a"), 2), e = SelPoint(SelKey(row: "c"), 3)
        #expect(SelectionText.range(of: SelKey(row: "a"), length: 10, start: s, end: e, rowIndex: idx) == NSRange(location: 2, length: 8))
        #expect(SelectionText.range(of: SelKey(row: "b"), length: 4, start: s, end: e, rowIndex: idx) == NSRange(location: 0, length: 4))
        #expect(SelectionText.range(of: SelKey(row: "c"), length: 9, start: s, end: e, rowIndex: idx) == NSRange(location: 0, length: 3))
        #expect(SelectionText.range(of: SelKey(row: "c", path: [1]), length: 9, start: s, end: e, rowIndex: idx) == nil)
        #expect(SelectionText.range(of: SelKey(row: "a"), length: 10, start: SelPoint(SelKey(row: "a"), 4), end: SelPoint(SelKey(row: "a"), 4), rowIndex: idx) == nil)
    }

    @Test func composeJoinsPiecesInOrder() {
        let pieces = [SelKey(row: "b"): "둘째 줄", SelKey(row: "a"): "첫째 문단", SelKey(row: "c"): "셋째"]
        let text = SelectionText.compose(pieces, start: SelPoint(SelKey(row: "a"), 3), end: SelPoint(SelKey(row: "c"), 1), rowIndex: idx)
        #expect(text == "문단\n둘째 줄\n셋")
    }
}

import Foundation

/// 채팅에서 고를 수 있는 글 조각의 자리: 채팅 줄 id + 줄 안 경로(블록·표 칸 순서)
public struct SelKey: Hashable, Sendable {
    public let row: String
    public let path: [Int]

    public init(row: String, path: [Int] = []) {
        self.row = row
        self.path = path
    }

    public func appending(_ i: Int) -> SelKey { SelKey(row: row, path: path + [i]) }
}

/// 고른 자리 한 곳(조각 + 그 안 UTF-16 위치)
public struct SelPoint: Equatable, Sendable {
    public let key: SelKey
    public let offset: Int

    public init(_ key: SelKey, _ offset: Int) {
        self.key = key
        self.offset = offset
    }
}

/// 채팅 전체 고르기의 순서·범위·글 규칙. 줄 순서는 rowIndex 가 준다(앞에 이전 기록이 붙어도 id 로 찾는다)
public enum SelectionText {
    /// a 가 b 보다 앞인지: 줄 순서 → 경로 사전순(짧은 쪽이 앞)
    public static func less(_ a: SelKey, _ b: SelKey, rowIndex: (String) -> Int?) -> Bool {
        if a.row != b.row { return (rowIndex(a.row) ?? .max) < (rowIndex(b.row) ?? .max) }
        for (x, y) in zip(a.path, b.path) where x != y { return x < y }
        return a.path.count < b.path.count
    }

    /// 앞 자리·뒤 자리로 정리
    public static func ordered(_ a: SelPoint, _ b: SelPoint, rowIndex: (String) -> Int?) -> (start: SelPoint, end: SelPoint) {
        if a.key == b.key { return a.offset <= b.offset ? (a, b) : (b, a) }
        return less(a.key, b.key, rowIndex: rowIndex) ? (a, b) : (b, a)
    }

    /// 조각 key(길이 length) 안에서 칠할 범위. 범위 밖이거나 비면 nil
    public static func range(of key: SelKey, length: Int, start: SelPoint, end: SelPoint, rowIndex: (String) -> Int?) -> NSRange? {
        let afterStart = key == start.key || less(start.key, key, rowIndex: rowIndex)
        let beforeEnd = key == end.key || less(key, end.key, rowIndex: rowIndex)
        guard afterStart, beforeEnd else { return nil }
        let lo = key == start.key ? min(max(0, start.offset), length) : 0
        let hi = key == end.key ? min(max(0, end.offset), length) : length
        return hi > lo ? NSRange(location: lo, length: hi - lo) : nil
    }

    /// 고른 글: 순서대로 조각마다 범위를 잘라 줄바꿈으로 잇는다(알려진 조각만)
    public static func compose(_ pieces: [SelKey: String], start: SelPoint, end: SelPoint, rowIndex: (String) -> Int?) -> String {
        pieces.keys
            .sorted { less($0, $1, rowIndex: rowIndex) }
            .compactMap { k -> String? in
                let s = pieces[k]! as NSString
                guard let r = range(of: k, length: s.length, start: start, end: end, rowIndex: rowIndex) else { return nil }
                return s.substring(with: r)
            }
            .joined(separator: "\n")
    }
}

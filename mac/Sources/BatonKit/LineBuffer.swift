import Foundation

/// 바이트를 `\n` 으로 끊는다. 한글이 조각 경계에서 잘려도 줄이 완성된 뒤에 디코드하므로 안전하다.
public struct LineBuffer {
    private var pending = Data()

    public init() {}

    public mutating func append(_ data: Data) -> [Data] {
        var lines: [Data] = []
        var start = 0  // data 안 오프셋 (data 가 슬라이스여도 startIndex 와 무관)
        let ends: [Int] = data.withUnsafeBytes { raw in
            var found: [Int] = []
            guard let base = raw.baseAddress else { return found }
            while start < raw.count, let p = memchr(base + start, 0x0A, raw.count - start) {
                let i = base.distance(to: UnsafeRawPointer(p))
                found.append(i)
                start = i + 1
            }
            return found
        }
        start = 0
        for i in ends {
            let piece = data[(data.startIndex + start)..<(data.startIndex + i)]
            var line = pending
            line.append(piece)
            pending = Data()
            if !line.isEmpty { lines.append(line) }
            start = i + 1
        }
        pending.append(data[(data.startIndex + start)...])
        return lines
    }
}

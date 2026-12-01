import Foundation
import Testing
@testable import BatonKit

@Suite struct LineBufferTests {
    @Test func splitsAndKeepsPartial() {
        var b = LineBuffer()
        #expect(b.append(Data("a\nb".utf8)) == [Data("a".utf8)])
        #expect(b.append(Data("c\n".utf8)) == [Data("bc".utf8)])
        #expect(b.append(Data("\n\nx\n".utf8)) == [Data("x".utf8)])  // 빈 줄은 버린다
    }

    @Test func koreanSplitMidCharacter() {
        let bytes = Array("한글\n".utf8)  // 한 = 3바이트
        var b = LineBuffer()
        #expect(b.append(Data(bytes[0..<2])) == [])
        let lines = b.append(Data(bytes[2...]))
        #expect(lines.map { String(decoding: $0, as: UTF8.self) } == ["한글"])
    }
}

@Suite struct LineBufferSliceTests {
    @Test func sliceWithOffsetStartIndex() {
        let whole = Data("xxa\nb\ncd".utf8)
        let slice = whole[2...]  // startIndex 2
        var b = LineBuffer()
        #expect(b.append(slice) == [Data("a".utf8), Data("b".utf8)])
        #expect(b.append(Data("\n".utf8)) == [Data("cd".utf8)])
    }

    @Test func emptyAndLargeLine() {
        var b = LineBuffer()
        #expect(b.append(Data()) == [])
        let big = Data(repeating: 0x61, count: 2_000_000)
        #expect(b.append(big) == [])
        #expect(b.append(Data("\n".utf8)).first?.count == 2_000_000)
    }
}

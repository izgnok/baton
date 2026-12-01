import Foundation
import Testing
@testable import BatonKit

@Suite struct FileSignatureTests {
    @Test func changesWithContentAndTime() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("sig-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: url) }
        #expect(FileSignature(path: url.path) == nil)
        try Data("a".utf8).write(to: url)
        let first = try #require(FileSignature(path: url.path))
        #expect(FileSignature(path: url.path) == first)  // 안 바뀌면 같다
        try Data("ab".utf8).write(to: url)
        #expect(FileSignature(path: url.path) != first)  // 크기가 바뀜
        let same = try #require(FileSignature(path: url.path))
        #expect(same.size == 2)
    }
}

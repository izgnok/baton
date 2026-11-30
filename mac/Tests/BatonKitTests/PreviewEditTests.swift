import Foundation
import Testing
@testable import BatonKit

@Suite struct PreviewEditTests {
    private func big(_ n: Int = PreviewText.limit + 1) -> Data { Data(repeating: 0x61, count: n) }

    @Test func textKindsAreEditable() {
        #expect(PreviewEdit.state(kind: .markdown, data: Data("# 제목".utf8)) == .editable)
        #expect(PreviewEdit.state(kind: .other, data: Data("{\"a\":1}".utf8)) == .editable)
        #expect(PreviewEdit.state(kind: .html, data: Data("<p>안녕</p>".utf8)) == .editable)
        #expect(PreviewEdit.state(kind: .other, data: Data()) == .editable)
    }

    @Test func nonTextIsBlocked() {
        #expect(PreviewEdit.state(kind: .image, data: Data("x".utf8)) == .notText)
        #expect(PreviewEdit.state(kind: .pdf, data: Data("x".utf8)) == .notText)
        #expect(PreviewEdit.state(kind: .other, data: Data([0x61, 0x00, 0x62])) == .notText)
        #expect(PreviewEdit.state(kind: .markdown, data: Data([0xFF, 0xFE, 0x41])) == .notText) // UTF-8 이 아님
    }

    @Test func cutFilesAreBlockedExceptHtml() {
        #expect(PreviewEdit.state(kind: .markdown, data: big()) == .tooBig)
        #expect(PreviewEdit.state(kind: .other, data: big()) == .tooBig)
        #expect(PreviewEdit.state(kind: .other, data: big(PreviewText.limit)) == .editable)
        #expect(PreviewEdit.state(kind: .html, data: big()) == .editable)
    }

    @Test func saveOverwritesAtomically() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("baton-edit-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("정리.md")
        try Data("옛 내용".utf8).write(to: url)
        try PreviewEdit.save("새 내용\n한글 ✓", to: url)
        #expect(try String(contentsOf: url, encoding: .utf8) == "새 내용\n한글 ✓")
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path) == ["정리.md"]) // 임시 파일이 남지 않는다
    }
}

import Testing
@testable import BatonKit

@Suite struct SendRemainderTests {
    @Test func sameTextClears() { #expect(SendRemainder.after(sent: "안녕", current: "안녕") == "") }
    @Test func keepsWhatWasTypedAfter() { #expect(SendRemainder.after(sent: "안녕", current: "안녕\n이어서") == "이어서") }
    @Test func editedBeforeLeavesAlone() { #expect(SendRemainder.after(sent: "안녕", current: "안") == nil) }
}

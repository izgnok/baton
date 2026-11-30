import Testing
@testable import BatonKit

@Suite struct SidebarLayoutTests {
    private func room(_ id: Int, pinned: Bool = false, cat: Int? = nil, pos: Double = 0, at: Double = 0) -> SidebarRoom {
        .init(id: id, name: "r\(id)", pinned: pinned, categoryId: cat, position: pos, lastActivityAt: at)
    }
    private func cat(_ id: Int, pos: Double) -> SidebarCategory { .init(id: id, name: "c\(id)", position: pos, collapsed: false) }
    private func ids(_ s: SidebarSection) -> [Int] { s.rooms.map(\.id) }

    @Test func sectionsOrderPinnedCategoriesUnsorted() {
        let rooms = [
            room(1, pinned: true, pos: 2), room(2, pinned: true, pos: 1),
            room(3, cat: 20, pos: 2), room(4, cat: 20, pos: 1), room(5, cat: 10, pos: 1),
            room(6, at: 5), room(7, at: 9),
        ]
        let s = SidebarLayout.sections(rooms: rooms, categories: [cat(20, pos: 2), cat(10, pos: 1)])
        #expect(s.map(\.kind) == [.pinned, .category(cat(10, pos: 1)), .category(cat(20, pos: 2)), .unsorted])
        #expect(s.map(ids) == [[2, 1], [5], [4, 3], [7, 6]])
    }

    @Test func pinnedRoomNotRepeatedInCategory() {
        let s = SidebarLayout.sections(rooms: [room(1, pinned: true, cat: 10)], categories: [cat(10, pos: 1)])
        #expect(s.map(ids) == [[1], [], []])
    }

    @Test func emptyPinnedHiddenOthersKept() {
        let s = SidebarLayout.sections(rooms: [], categories: [cat(10, pos: 1)])
        #expect(s.map(\.kind) == [.category(cat(10, pos: 1)), .unsorted])
        #expect(s.map(ids) == [[], []])
    }

    @Test func unknownCategoryFallsToUnsorted() {
        let s = SidebarLayout.sections(rooms: [room(1, cat: 99)], categories: [cat(10, pos: 1)])
        #expect(s.map(ids) == [[], [1]])
    }

    @Test func positionBetween() {
        #expect(SidebarLayout.position(between: 1, and: 2) == 1.5)
        #expect(SidebarLayout.position(between: nil, and: 2) == 1)
        #expect(SidebarLayout.position(between: 3, and: nil) == 4)
        #expect(SidebarLayout.position(between: nil, and: nil) == 1)
    }
}

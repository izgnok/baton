import Foundation

public struct SidebarRoom: Sendable, Equatable {
    public var id: Int
    public var name: String
    public var pinned: Bool
    public var categoryId: Int?
    public var position: Double
    public var lastActivityAt: Double

    public init(id: Int, name: String, pinned: Bool, categoryId: Int?, position: Double, lastActivityAt: Double) {
        self.id = id; self.name = name; self.pinned = pinned
        self.categoryId = categoryId; self.position = position; self.lastActivityAt = lastActivityAt
    }
}

public struct SidebarCategory: Sendable, Equatable {
    public var id: Int
    public var name: String
    public var position: Double
    public var collapsed: Bool

    public init(id: Int, name: String, position: Double, collapsed: Bool) {
        self.id = id; self.name = name; self.position = position; self.collapsed = collapsed
    }
}

public enum SidebarSectionKind: Sendable, Equatable { case pinned, category(SidebarCategory), unsorted }

public struct SidebarSection: Sendable, Equatable {
    public var kind: SidebarSectionKind
    public var rooms: [SidebarRoom]

    public init(kind: SidebarSectionKind, rooms: [SidebarRoom]) {
        self.kind = kind; self.rooms = rooms
    }
}

public enum SidebarLayout {
    /// 고정됨(비면 뺌) → 카테고리(position 순, 비어도 남김) → 분류 안 됨(최근 활동 순)
    public static func sections(rooms: [SidebarRoom], categories: [SidebarCategory]) -> [SidebarSection] {
        let byPosition = { (a: SidebarRoom, b: SidebarRoom) in (a.position, a.id) < (b.position, b.id) }
        var out: [SidebarSection] = []
        let pinned = rooms.filter(\.pinned).sorted(by: byPosition)
        if !pinned.isEmpty { out.append(.init(kind: .pinned, rooms: pinned)) }
        let known = Set(categories.map(\.id))
        for c in categories.sorted(by: { ($0.position, $0.id) < ($1.position, $1.id) }) {
            out.append(.init(kind: .category(c), rooms: rooms.filter { !$0.pinned && $0.categoryId == c.id }.sorted(by: byPosition)))
        }
        let rest = rooms.filter { !$0.pinned && !($0.categoryId.map(known.contains) ?? false) }
            .sorted { ($1.lastActivityAt, $0.id) < ($0.lastActivityAt, $1.id) }
        out.append(.init(kind: .unsorted, rooms: rest))
        return out
    }

    /// before·after 는 놓을 자리 앞뒤 줄의 position(맨 앞이면 before nil, 맨 끝이면 after nil)
    public static func position(between before: Double?, and after: Double?) -> Double {
        switch (before, after) {
        case let (b?, a?): return (b + a) / 2
        case let (b?, nil): return b + 1
        case let (nil, a?): return a - 1
        case (nil, nil): return 1
        }
    }
}

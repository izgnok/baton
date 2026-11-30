import Foundation

/// 답 안에서 도구·생각 줄이 이어진 구간을 하나의 접히는 묶음으로 나눈다(화면과 무관한 순수 함수)
public enum StepGroups {
    public enum Chunk: Equatable, Sendable {
        case single(Int)
        case steps(Range<Int>)
    }

    /// isStep[i] 가 true 인 줄이 minRun 개 이상 이어지면 한 묶음, 나머지는 한 줄씩
    public static func chunks(_ isStep: [Bool], minRun: Int = 2) -> [Chunk] {
        var out: [Chunk] = []
        var i = 0
        while i < isStep.count {
            guard isStep[i] else { out.append(.single(i)); i += 1; continue }
            var j = i
            while j < isStep.count && isStep[j] { j += 1 }
            if j - i >= minRun { out.append(.steps(i..<j)) } else { (i..<j).forEach { out.append(.single($0)) } }
            i = j
        }
        return out
    }

    /// 끝난 묶음 머리줄
    public static func doneTitle(_ count: Int) -> String { "작업 \(count)개" }
}

import Foundation

/// Claude 선택 창(AskUserQuestion) 질문 하나
public struct AskQuestion: Equatable, Sendable {
    public struct Option: Equatable, Sendable {
        public let label: String
        public let description: String
        /// 라벨 끝의 "(Recommended)"·"(추천)" 를 뗀 표시용 이름과 추천 여부
        public var name: String { QuestionForm.stripRecommended(label).name }
        public var recommended: Bool { QuestionForm.stripRecommended(label).recommended }
    }

    public let question: String
    public let header: String
    public let options: [Option]
    public let multiSelect: Bool
}

/// 질문 하나에 대한 고른 값: 고른 선택지 라벨들 + 기타(직접 입력)
public struct AskChoice: Equatable, Sendable {
    public var picked: [String] = []
    public var other: String = ""
    public var otherOn = false

    public init(picked: [String] = [], other: String = "", otherOn: Bool = false) {
        self.picked = picked
        self.other = other
        self.otherOn = otherOn
    }
}

/// 선택 창 입력 해석과 답 만들기
public enum QuestionForm {
    public static let toolName = "AskUserQuestion"

    public static func parse(_ input: JSON?) -> [AskQuestion] {
        (input?["questions"]?.array ?? []).compactMap { q in
            guard let question = q["question"]?.string, !question.isEmpty else { return nil }
            let options = (q["options"]?.array ?? []).compactMap { o -> AskQuestion.Option? in
                guard let label = o["label"]?.string, !label.isEmpty else { return nil }
                return AskQuestion.Option(label: label, description: o["description"]?.string ?? "")
            }
            return AskQuestion(question: question, header: q["header"]?.string ?? "", options: options, multiSelect: q["multiSelect"]?.bool ?? false)
        }
    }

    public static func stripRecommended(_ label: String) -> (name: String, recommended: Bool) {
        for tag in ["(Recommended)", "(recommended)", "(추천)"] where label.hasSuffix(tag) {
            return (String(label.dropLast(tag.count)).trimmingCharacters(in: .whitespaces), true)
        }
        return (label, false)
    }

    /// 질문 하나의 답 글: 고른 라벨들(여러 개면 ", "), 기타를 켰으면 직접 쓴 글. 비면 nil
    public static func answer(_ c: AskChoice) -> String? {
        var parts = c.picked
        let other = c.other.trimmingCharacters(in: .whitespacesAndNewlines)
        if c.otherOn, !other.isEmpty { parts.append(other) }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// 모든 질문에 답했을 때만 질문 문구 → 답 글. 하나라도 비면 nil(제출 버튼을 막는다)
    public static func answers(_ questions: [AskQuestion], _ choices: [AskChoice]) -> [String: String]? {
        guard questions.count == choices.count else { return nil }
        var out: [String: String] = [:]
        for (q, c) in zip(questions, choices) {
            guard let a = answer(c) else { return nil }
            out[q.question] = a
        }
        return out
    }

    /// 한 선택지를 눌렀을 때: 하나만 고르는 질문은 바꿔 끼우고(기타 끔), 여러 개는 켜고 끈다
    public static func toggle(_ c: AskChoice, label: String, multi: Bool) -> AskChoice {
        var c = c
        if multi {
            if let i = c.picked.firstIndex(of: label) { c.picked.remove(at: i) } else { c.picked.append(label) }
        } else {
            c.picked = [label]
            c.otherOn = false
        }
        return c
    }

    /// 기타를 눌렀을 때: 하나만 고르는 질문은 고른 선택지를 비운다
    public static func toggleOther(_ c: AskChoice, multi: Bool) -> AskChoice {
        var c = c
        c.otherOn = multi ? !c.otherOn : true
        if !multi { c.picked = [] }
        return c
    }
}

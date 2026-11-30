import Foundation

/// 공유 파일 미리보기 창의 편집 가능 판정과 저장
public enum PreviewEdit {
    public enum State: Sendable, Equatable {
        /// 글로 고칠 수 있다
        case editable
        /// 크기 때문에 앞부분만 보여 주는 글: 고치면 뒷부분이 사라지므로 막는다
        case tooBig
        /// 이미지·PDF·바이너리·UTF-8 이 아닌 글
        case notText
    }

    public static let tooBigNote = "파일이 커서 여기서는 고칠 수 없어요 · 기본 앱으로 열어 주세요"
    public static let dirtyTitle = "저장하지 않은 변경이 있어요"
    public static let dirtyMessage = "저장하지 않고 넘어가면 고친 내용이 없어져요"
    public static let savedToast = "저장했어요 · 모두에게 반영돼요"

    /// html 은 미리보기가 통째로 읽으므로 크기 제한이 없고, 그 밖의 글은 미리보기가 앞 `PreviewText.limit` 만 읽는다(잘리면 편집 불가)
    public static func state(kind: PanelText.FileKind, data: Data) -> State {
        switch kind {
        case .image, .pdf: return .notText
        case .markdown, .html, .other: break
        }
        if PanelText.isBinary(data) || String(data: data, encoding: .utf8) == nil { return .notText }
        if kind != .html, data.count > PreviewText.limit { return .tooBig }
        return .editable
    }

    /// 편집기에 넣을 글(UTF-8 이 아니면 nil)
    public static func text(_ data: Data) -> String? { String(data: data, encoding: .utf8) }

    /// 임시 파일에 쓴 뒤 바꿔치기해서 덮어쓴다(쓰다 멈춰도 원본이 반쯤 깨지지 않는다)
    public static func save(_ text: String, to url: URL) throws {
        try Data(text.utf8).write(to: url, options: .atomic)
    }
}

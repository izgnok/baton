import Foundation

public enum VisualKind: Sendable, Equatable { case html, image }

public enum VisualLine {
    /// 문단 글 전체가 `@outputs/<경로>` 하나(앞뒤 공백 허용)이고 확장자가 카드 대상이면 (경로 "outputs/…", 종류)
    public static func match(_ paragraph: String) -> (path: String, kind: VisualKind)? {
        let text = paragraph.trimmingCharacters(in: .whitespacesAndNewlines)
        // 언급 규칙은 SharedMention 과 같게(`@shared/…` 형태·끝 문장부호 처리 포함)
        guard let t = SharedMention.tokens(in: text).first, t.range == text.startIndex..<text.endIndex,
              t.path.hasPrefix("outputs/") else { return nil }
        switch (t.path as NSString).pathExtension.lowercased() {
        case "html", "htm", "svg": return (t.path, .html)
        case "png", "jpg", "jpeg", "gif", "webp": return (t.path, .image)
        default: return nil
        }
    }
}

import Foundation

public enum VisualKind: Sendable, Equatable { case html, image }

public enum VisualLine {
    /// 문단 글 전체가 `@outputs/<경로>` 하나(앞뒤 공백 허용)이고 확장자가 카드 대상이면 (경로 "outputs/…", 종류)
    public static func match(_ paragraph: String) -> (path: String, kind: VisualKind)? {
        let text = paragraph.trimmingCharacters(in: .whitespacesAndNewlines)
        // 언급 규칙은 SharedMention 과 같게(`@shared/…` 형태·끝 문장부호 처리 포함)
        guard let t = SharedMention.tokens(in: text).first, t.range == text.startIndex..<text.endIndex,
              t.path.hasPrefix("outputs/"), let k = kind(t.path) else { return nil }
        return (t.path, k)
    }

    /// Claude 가 쓴 파일 경로(`…/shared/outputs/x.html`)가 카드 대상이면 ("outputs/x.html", 종류). 답에 `@` 줄이 없어도 카드를 붙일 때 쓴다
    public static func written(_ filePath: String) -> (path: String, kind: VisualKind)? {
        guard let r = filePath.range(of: "/shared/outputs/", options: .backwards) else { return nil }
        let path = "outputs/" + filePath[r.upperBound...]
        guard path.count > "outputs/".count, let k = kind(path) else { return nil }
        return (path, k)
    }

    private static func kind(_ path: String) -> VisualKind? {
        switch (path as NSString).pathExtension.lowercased() {
        case "html", "htm", "svg": .html
        case "png", "jpg", "jpeg", "gif", "webp": .image
        default: nil
        }
    }
}

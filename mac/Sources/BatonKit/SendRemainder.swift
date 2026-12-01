import Foundation

/// 보내기가 끝난 뒤 입력칸에 남길 글. 보내는 동안 이어서 친 글을 지우지 않는다
public enum SendRemainder {
    /// `sent`: 보낼 때 잡아 둔 글, `current`: 지금 입력칸 글. 돌려준 값으로 갈아 끼우고, nil 이면 그대로 둔다
    /// (같으면 비운다 · 앞부분이 그대로면 보낸 만큼만 떼고 앞쪽 공백을 정리한다 · 앞부분이 바뀌었으면 그대로)
    public static func after(sent: String, current: String) -> String? {
        if current == sent { return "" }
        guard current.hasPrefix(sent) else { return nil }
        return String(current.dropFirst(sent.count).drop(while: \.isWhitespace))
    }
}

import Foundation

/// 파일이 바뀌었는지 내용을 읽지 않고 알아보는 표식(크기 + 수정 시각, 나노초까지)
public struct FileSignature: Equatable, Sendable {
    public let size: Int
    public let seconds: Int
    public let nanos: Int

    public init(size: Int, seconds: Int, nanos: Int) {
        self.size = size
        self.seconds = seconds
        self.nanos = nanos
    }

    /// 파일이 없거나 읽을 수 없으면 nil
    public init?(path: String) {
        var st = stat()
        guard stat(path, &st) == 0 else { return nil }
        self.init(size: Int(st.st_size), seconds: Int(st.st_mtimespec.tv_sec), nanos: Int(st.st_mtimespec.tv_nsec))
    }
}

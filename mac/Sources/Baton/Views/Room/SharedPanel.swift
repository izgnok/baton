import SwiftUI

/// 공유 파일 탭: 오른쪽 위 [Finder에서 열기] 텍스트 버튼 + 폴더별 파일 목록(머리줄 칸 없이 한 칸)
struct SharedPanel: View {
    let model: RoomModel
    /// 불러오기가 끝났는데 목록이 없다 = 못 읽음
    @Local private var failed = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Spacer(minLength: 0)
                    Button("Finder에서 열기") { Task { await model.openShared(nil, reveal: false) } }
                        .buttonStyle(TextButtonStyle(color: Theme.accentText))
                        .help("이 방의 공유 폴더를 Finder에서 열어요. 고쳐서 저장하면 모두에게 반영돼요")
                }
                list
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
        }
        .task { await load() }
    }

    @ViewBuilder private var list: some View {
        if let shared = model.shared {
            if shared.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("아직 공유된 파일이 없어요").typo(.ui).foregroundStyle(Theme.text)
                }
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(PanelText.sharedGroups(shared), id: \.dir) { g in
                        if !g.dir.isEmpty {
                            Text("\(g.dir)/").typo(.captionStrong).foregroundStyle(Theme.sub)
                                .lineLimit(1).truncationMode(.middle).help("\(g.dir)/")
                                .padding(.top, 8).padding(.bottom, 2).padding(.horizontal, 8)
                        }
                        ForEach(g.files, id: \.path) { f in row(f) }
                    }
                }
            }
        } else if failed {
            HStack(spacing: 8) {
                Text("파일 목록을 불러오지 못했어요").typo(.ui).foregroundStyle(Theme.dangerText)
                Button("다시 시도") { Task { await load() } }.buttonStyle(TextButtonStyle(color: Theme.accentText))
            }
            .padding(.top, 8)
        } else {
            Text("불러오는 중…").typo(.ui).foregroundStyle(Theme.sub).padding(.top, 8)
        }
    }

    private func load() async {
        failed = false
        await model.loadShared()
        failed = model.shared == nil
    }

    private func row(_ f: PanelText.SharedFile) -> some View {
        Button { model.openPreview(f.path) } label: {
            HStack(spacing: 8) {
                Image(systemName: icon(f.path)).font(.system(size: 13)).foregroundStyle(Theme.sub).frame(width: 16)
                Text(f.name).typo(.ui).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8)
            .frame(height: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(f.path)
        .simultaneousGesture(TapGesture(count: 2).onEnded { Task { await model.openShared(f.path, reveal: false) } })
        .contextMenu {
            Button("기본 앱으로 열기") { Task { await model.openShared(f.path, reveal: false) } }
            Button("Finder에서 보기") { Task { await model.openShared(f.path, reveal: true) } }
        }
    }

    private func icon(_ path: String) -> String {
        switch PanelText.fileKind(path) {
        case .markdown: "doc.text"
        case .html: "globe"
        case .image: "photo"
        case .pdf: "doc.richtext"
        case .other: "doc"
        }
    }
}

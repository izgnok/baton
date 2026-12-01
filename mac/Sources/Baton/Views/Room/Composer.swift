import SwiftUI

/// 방 화면 아래 입력창: [Claude/사람] 전환 · 모델·노력·권한 선택 · [도구] · 여러 줄 입력 · [보내기] (점검표 3.4)
struct Composer: View {
    let model: RoomModel

    private var cm: ComposerModel { model.composer }
    @Local private var confirmBypass = false
    @Local private var toolsOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let note = cm.note {
                Text(note).typo(.ui).foregroundStyle(Theme.dangerText)
            }
            toolbar
            if !cm.attachments.isEmpty { chips }
            HStack(alignment: .bottom, spacing: 8) {
                attachButton
                toolsButton
                field
                if cm.uploading {
                    // 큰 첨부를 올리는 동안 보내기 버튼 자리에 진행 표시
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("올리는 중…").typo(.ui).foregroundStyle(Theme.sub)
                        Button("취소") { cm.cancelSend() }.buttonStyle(.text)
                    }
                    .frame(height: 36)
                } else {
                    Button("보내기") { cm.send() }
                        .buttonStyle(.baton(.primary, .big))
                        .disabled(cm.sending)
                        .keyboardShortcut(.return, modifiers: .command) // Enter 는 입력칸이 처리한다
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        .background(Theme.bg)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
        .overlay(alignment: .topLeading) {
            if cm.isOpen {
                // 팝업 아래쪽이 입력창 위로 8만큼 겹친다
                AutocompleteView(model: cm)
                    .padding(.leading, 20)
                    .offset(y: 8 - AutocompleteView.height(for: cm.items.count))
            }
        }
        .onDrop(of: [.fileURL], isTargeted: Binding(get: { cm.dropTargeted }, set: { cm.dropTargeted = $0 })) { providers in
            for p in providers {
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task { @MainActor in cm.addFiles([url]) }
                }
            }
            return true
        }
        .sheet(isPresented: $confirmBypass) {
            ConfirmSheet(title: "권한을 무시할까요?", message: ComposerText.bypassConfirmMessage, confirmLabel: "바꾸기", danger: true) {
                model.savePermission(ComposerText.bypassPermission)
            }
        }
        .zIndex(1)
    }

    // MARK: 첨부: 칩 줄 · 📎 버튼

    private static let thumbSize: CGFloat = 56

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(cm.attachments) { a in
                    if let t = a.thumb { thumbChip(a, t) } else if a.isImage { thumbChip(a, nil) } else { fileChip(a) }
                }
            }
        }
        .frame(height: cm.attachments.contains { $0.isImage } ? Self.thumbSize : 24)
    }

    /// 이미지 첨부: 미리보기 + 오른쪽 위 ✕
    private func thumbChip(_ a: Attachment, _ t: NSImage?) -> some View {
        Group {
            if let t { Image(nsImage: t).resizable().scaledToFill() }
            else { Image(systemName: "photo").font(.system(size: 18)).foregroundStyle(Theme.sub) } // 미리보기를 만드는 동안
        }
            .frame(width: Self.thumbSize, height: Self.thumbSize).clipped()
            .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.line, lineWidth: 1))
            .overlay(alignment: .topTrailing) {
                Button { cm.removeAttachment(a.id) } label: {
                    Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(.white)
                        .frame(width: 16, height: 16).background(Circle().fill(.black.opacity(0.6))).contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(3)
                .disabled(cm.sending)
                .help("빼기")
                .accessibilityLabel("\(a.name) 빼기")
            }
            .help(a.name)
            .accessibilityLabel(a.name)
    }

    private func fileChip(_ a: Attachment) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "paperclip").font(.system(size: 11)).foregroundStyle(Theme.sub)
            Text(a.name).typo(.caption).foregroundStyle(Theme.text)
                .lineLimit(1).truncationMode(.middle).frame(maxWidth: 220).help(a.name)
            Button { cm.removeAttachment(a.id) } label: {
                Image(systemName: "xmark").font(.system(size: 9, weight: .bold)).foregroundStyle(Theme.sub)
                    .frame(width: 16, height: 16).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(cm.sending)
            .help("빼기")
            .accessibilityLabel("\(a.name) 빼기")
        }
        .padding(.leading, 8).padding(.trailing, 4).frame(height: 24)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
    }

    private var attachButton: some View {
        Button { cm.pickFiles() } label: {
            Image(systemName: "paperclip").font(.system(size: 15)).foregroundStyle(Theme.sub)
                .frame(width: 36, height: 36)
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(cm.sending)
        .help("파일 첨부 (여기에 끌어다 놓거나 ⌘V 로 이미지를 붙여넣어도 돼요)")
        .accessibilityLabel("파일 첨부")
    }

    private var toolsButton: some View {
        Button { toolsOpen.toggle() } label: {
            Image(systemName: "puzzlepiece.extension").font(.system(size: 15)).foregroundStyle(Theme.sub)
                .frame(width: 36, height: 36)
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("이 방에서 쓸 내 도구")
        .accessibilityLabel("이 방에서 쓸 내 도구")
        .popover(isPresented: $toolsOpen, arrowEdge: .top) { ToolsPopover(tools: model.tools) }
    }

    // MARK: 줄 1: 대상 · 모델 · 노력 · 권한

    private var toolbar: some View {
        // 좁은 창(최소 960)에서는 "노력"·"권한" 앞말을 빼 한 줄에 들어오게 한다
        ViewThatFits(in: .horizontal) {
            toolbarRow(compact: false)
            toolbarRow(compact: true)
        }
        .frame(height: 24)
    }

    private func toolbarRow(compact: Bool) -> some View {
        let dM = model.defaultModel
        let dE = model.defaultEffort
        let mine = model.myModel
        let help = ComposerText.roomSettingHelp(model: dM, effort: dE)
        let effortTitle = ComposerText.effortTitle(mine: mine.effort, roomDefault: dE)
        let permissionTitle = ComposerText.permissionTitle(model.myPermission)
        return HStack(spacing: 8) {
            ModeSwitch(mode: cm.mode, onPick: cm.setMode)
            PickMenu(
                title: ComposerText.modelTitle(mine: mine.model, roomDefault: dM),
                options: ComposerText.options(modelOptions(mine.model), roomDefault: dM, label: Format.modelLabel),
                current: mine.model == dM ? "" : mine.model,
                mine: !mine.model.isEmpty, help: help,
                onPick: { model.saveMyModel(model: $0, effort: mine.effort) })
            PickMenu(
                title: compact ? Self.dropPrefix(effortTitle, "노력 ") : effortTitle,
                options: ComposerText.options(effortOptions(mine.effort), roomDefault: dE, label: Format.effortLabel),
                current: mine.effort == dE ? "" : mine.effort,
                mine: !mine.effort.isEmpty, help: help.isEmpty ? "노력" : "노력 · " + help,
                onPick: { model.saveMyModel(model: mine.model, effort: $0) })
            PickMenu(
                title: compact ? Self.dropPrefix(permissionTitle, "권한 ") : permissionTitle,
                options: ComposerText.permissionModes.map { ($0.value, ComposerText.permissionItem($0)) },
                current: model.myPermission,
                help: "권한 · 이 방, 내 요청에만 적용돼요",
                onPick: { mode in
                    if mode == ComposerText.bypassPermission, model.myPermission != mode { confirmBypass = true } else { model.savePermission(mode) }
                })
            Spacer(minLength: 0)
        }
    }

    private static func dropPrefix(_ s: String, _ p: String) -> String { s.hasPrefix(p) ? String(s.dropFirst(p.count)) : s }

    /// 저장된 값이 목록에 없어도 보이게
    private func modelOptions(_ current: String) -> [String] {
        current.isEmpty || Format.models.contains(current) ? Format.models : Format.models + [current]
    }

    private func effortOptions(_ current: String) -> [String] {
        current.isEmpty || ComposerModel.efforts.contains(current) ? ComposerModel.efforts : ComposerModel.efforts + [current]
    }

    // MARK: 줄 2: 입력칸

    private var field: some View {
        ComposerField(model: cm)
            .frame(maxWidth: .infinity) // 띄어쓰기 없는 긴 글이 창을 옆으로 밀지 않게
            .frame(height: cm.fieldHeight)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(cm.focused || cm.dropTargeted ? Theme.accent : .clear, lineWidth: 2))
            .overlay(alignment: .leading) { PlaceholderOverlay(cm: cm) }
    }
}

/// 입력칸 안내 글. 글자마다 바뀌는 `cm.text` 는 여기서만 읽어, 한 글자마다 입력창 전체가 다시 계산되지 않게 한다
private struct PlaceholderOverlay: View {
    let cm: ComposerModel

    var body: some View {
        if cm.text.isEmpty {
            Text(cm.placeholder).typo(.body).foregroundStyle(Theme.sub)
                .padding(.leading, 12).lineLimit(1).allowsHitTesting(false)
        }
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// [Claude/사람] 전환: 높이 24, 선택 칸은 다크에서 바탕보다 밝게(IN6)
private struct ModeSwitch: View {
    let mode: ComposerModel.Mode
    let onPick: (ComposerModel.Mode) -> Void

    var body: some View {
        HStack(spacing: 0) {
            ForEach([(ComposerModel.Mode.claude, "Claude"), (.human, "사람")], id: \.0) { m, label in
                let on = mode == m
                Button { onPick(m) } label: {
                    Text(label).typo(.captionStrong).foregroundStyle(on ? Theme.text : Theme.sub)
                        .padding(.horizontal, 12).frame(height: 20)
                        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(on ? Theme.segOn : .clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(label)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
        .fixedSize()
        .help("입력창에서 Tab 키로 바꿔요")
    }
}

/// 모델·노력·권한 선택 상자: 높이 24. 모델·노력은 방 설정 값에 "(기본값)"(빈 값). mine 이면 앞에 작은 점("내가 바꿈")
struct PickMenu: View {
    let title: String
    let options: [(value: String, label: String)]
    let current: String
    var mine = false
    var help = ""
    let onPick: (String) -> Void

    var body: some View {
        Menu {
            ForEach(options, id: \.value) { o in
                Button { onPick(o.value) } label: {
                    if o.value == current { Label(o.label, systemImage: "checkmark") } else { Text(o.label) }
                }
            }
        } label: {
            HStack(spacing: 4) {
                if mine { Circle().fill(Theme.accentText).frame(width: 5, height: 5) }
                Text(title).typo(.caption).foregroundStyle(Theme.text).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.sub)
            }
            .padding(.horizontal, 8).frame(height: 24)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.card))
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(help)
    }
}

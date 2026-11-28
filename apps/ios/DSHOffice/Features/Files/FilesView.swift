import AVKit
import PDFKit
import SwiftUI
import UIKit

struct FilesView: View {
    @Bindable var model: FilesModel

    var body: some View {
        List {
            if let failure = model.failure {
                ContentUnavailableView(
                    "Files unavailable", systemImage: "exclamationmark.triangle", description: Text(failure)
                )
            } else if model.files.isEmpty, !model.isLoading {
                ContentUnavailableView(
                    "No files yet", systemImage: "folder",
                    description: Text("Files created in your work appear here.")
                )
            } else {
                ForEach(model.files) { file in
                    Button {
                        if LiveDocumentRepository.canPreviewFile(file) {
                            model.open(file)
                        } else if offersRoomPlanRecovery(file) {
                            model.saveCopy(file)
                        } else {
                            model.open(file)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            OfficeIcon(systemImage: icon(file.contentType))
                            VStack(alignment: .leading, spacing: 3) {
                                Text(file.filename).lineLimit(2)
                                Text(ByteCountFormatter.string(fromByteCount: Int64(file.bytes), countStyle: .file))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if model.openingFileID == file.id || model.exportingFileID == file.id {
                                ProgressView()
                            } else if offersRoomPlanRecovery(file) {
                                Label("Save copy", systemImage: "arrow.down.doc")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(OfficeTheme.accent)
                            }
                        }
                        .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.openingFileID != nil || model.exportingFileID != nil || model.export != nil)
                    .accessibilityHint(
                        LiveDocumentRepository.canPreviewFile(file)
                            ? "Opens a private preview"
                            : offersRoomPlanRecovery(file)
                                ? "Exports an exact verified copy using the document picker"
                                : "Attempts to open a private preview"
                    )
                }
                if model.nextCursor != nil {
                    Button("Load more") { Task { await model.loadMore() } }
                        .disabled(model.isLoading)
                }
            }
        }
        .officeList()
        .navigationTitle("Files")
        .overlay { if model.isLoading, model.files.isEmpty { ProgressView() } }
        .task { if model.files.isEmpty { await model.load() } }
        .onDisappear { model.discardTransfers() }
        .sheet(
            item: Binding(
                get: { model.presentation },
                set: { if $0 == nil { Task { await model.closePresentation() } } }
            )
        ) { presentation in
            NavigationStack {
                DocumentPresentationView(presentation: presentation)
                    .navigationTitle(presentation.filename)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Close") { Task { await model.closePresentation() } }
                        }
                    }
            }
        }
        .sheet(
            item: Binding(
                get: { model.export },
                set: { if $0 == nil { Task { await model.closeExport() } } }
            )
        ) { export in
            ConversationResultPicker(export: export) { Task { await model.closeExport() } }
        }
    }

    private func icon(_ contentType: String) -> String {
        if contentType == "application/pdf" { return "doc.richtext" }
        if contentType.hasPrefix("image/") { return "photo" }
        if contentType.hasPrefix("audio/") { return "waveform" }
        if contentType.hasPrefix("video/") { return "play.rectangle" }
        return "doc"
    }

    private func offersRoomPlanRecovery(_ file: WorkspaceFile) -> Bool {
        file.contentType.split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "model/vnd.usdz+zip"
            && file.filename.lowercased().hasSuffix(".usdz")
    }
}

struct DocumentPresentationView: View {
    let presentation: DocumentPresentation

    var body: some View {
        switch presentation.kind {
        case .pdf:
            ProtectedPDFView(url: presentation.files[0]).ignoresSafeArea(edges: .bottom)
        case .image:
            ScrollView([.horizontal, .vertical]) {
                if let image = UIImage(contentsOfFile: presentation.files[0].path) {
                    Image(uiImage: image).resizable().scaledToFit()
                }
            }
        case .audio, .video:
            VideoPlayer(player: AVPlayer(url: presentation.files[0]))
        case .renderedPages:
            ScrollView {
                LazyVStack(spacing: 12) {
                    ForEach(Array(presentation.files.enumerated()), id: \.offset) { _, url in
                        if let image = UIImage(contentsOfFile: url.path) {
                            Image(uiImage: image)
                                .resizable().scaledToFit()
                                .background(.white)
                        }
                    }
                }.padding(12)
            }.background(Color(uiColor: .secondarySystemBackground))
        }
    }
}

struct LinkedWorkspaceFileView: View {
    let id: UUID
    let title: String
    @State private var model: FilesModel

    init(id: UUID, title: String, repository: any WorkspaceFileServing) {
        self.id = id
        self.title = title
        _model = State(initialValue: FilesModel(repository: repository))
    }

    var body: some View {
        Group {
            if let presentation = model.presentation {
                DocumentPresentationView(presentation: presentation)
            } else if let failure = model.failure {
                ContentUnavailableView {
                    Label("File unavailable", systemImage: "doc.badge.ellipsis")
                } description: {
                    Text(failure)
                } actions: {
                    Button("Try again") { model.open(id: id) }
                }
            } else {
                ProgressView("Opening file…")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(OfficeTheme.canvas)
        .navigationTitle(model.presentation?.filename ?? title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: id) { model.open(id: id) }
        .onDisappear { model.discardPreview() }
    }
}

private struct ProtectedPDFView: UIViewRepresentable {
    let url: URL

    func makeUIView(context _: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.document = PDFDocument(url: url)
        return view
    }

    func updateUIView(_: PDFView, context _: Context) {}
}

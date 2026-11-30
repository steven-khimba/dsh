import Foundation
import Observation
#if DEBUG
import UIKit
#endif

@MainActor
@Observable
final class FilesModel {
    let repository: any WorkspaceFileServing
    private(set) var files: [WorkspaceFile] = []
    private(set) var revision: String?
    private(set) var nextCursor: String?
    private(set) var presentation: DocumentPresentation?
    private(set) var export: DocumentExport?
    private(set) var isLoading = false
    private(set) var openingFileID: UUID?
    private(set) var exportingFileID: UUID?
    private(set) var failure: String?
    private var openTask: Task<Void, Never>?
    private var openRequest: UUID?
    private var exportTask: Task<Void, Never>?
    private var exportRequest: UUID?

    init(repository: any WorkspaceFileServing) {
        self.repository = repository
    }

    func load() async {
        guard !isLoading else { return }
        isLoading = true
        failure = nil
        defer { isLoading = false }
        do {
            let page = try await repository.files(cursor: nil)
            files = page.items
            revision = page.revision
            nextCursor = page.nextCursor
        } catch { failure = Self.message(error) }
    }

    func loadMore() async {
        guard !isLoading, let cursor = nextCursor else { return }
        isLoading = true
        failure = nil
        defer { isLoading = false }
        do {
            let page = try await repository.files(cursor: cursor)
            guard revision == page.revision else {
                await loadFreshAfterSnapshotChange()
                return
            }
            let existing = Set(files.map(\.id))
            files.append(contentsOf: page.items.filter { !existing.contains($0.id) })
            nextCursor = page.nextCursor
        } catch { failure = Self.message(error) }
    }

    func open(_ file: WorkspaceFile) {
        startOpening(id: file.id) { file }
    }

    @discardableResult
    func saveCopy(_ file: WorkspaceFile) -> Task<Void, Never>? {
        guard presentation == nil, export == nil, openingFileID == nil, exportingFileID == nil else { return nil }
        let request = UUID()
        exportRequest = request
        exportingFileID = file.id
        failure = nil
        let task = Task { [weak self, repository] in
            defer { self?.finishExport(request) }
            do {
                let value = try await repository.exportFile(file)
                guard let self, !Task.isCancelled, exportRequest == request else {
                    await repository.closeExport(value)
                    return
                }
                export = value
            } catch is CancellationError {
                // Cancellation is expected when the user leaves Files.
            } catch {
                guard let self, exportRequest == request, !Task.isCancelled else { return }
                failure = Self.message(error)
            }
        }
        exportTask = task
        return task
    }

    @discardableResult
    func open(id: UUID) -> Task<Void, Never>? {
        startOpening(id: id) { [repository] in try await repository.file(id: id) }
    }

    @discardableResult
    private func startOpening(
        id: UUID, resolve: @escaping @Sendable () async throws -> WorkspaceFile
    ) -> Task<Void, Never>? {
        guard presentation == nil else { return nil }
        cancelOpen()
        let request = UUID()
        openRequest = request
        openingFileID = id
        failure = nil
        let task = Task { [weak self] in
            guard let self else { return }
            defer { finishOpening(request) }
            do {
                let file = try await resolve()
                try Task.checkCancellation()
                guard file.id == id else { throw DocumentConsumerError.invalidMetadata }
                let value = try await repository.presentation(for: file)
                guard !Task.isCancelled, openRequest == request else {
                    await repository.close(value)
                    return
                }
                presentation = value
            } catch is CancellationError {
                // Cancellation is expected when the user leaves or selects another file.
            } catch {
                if openRequest == request, !Task.isCancelled {
                    failure = Self.message(error)
                }
            }
        }
        openTask = task
        return task
    }

    private func finishOpening(_ request: UUID) {
        guard openRequest == request else { return }
        openRequest = nil
        openTask = nil
        openingFileID = nil
    }

    private func finishExport(_ request: UUID) {
        guard exportRequest == request else { return }
        exportRequest = nil
        exportTask = nil
        exportingFileID = nil
    }

    func closePresentation() async {
        guard let value = presentation else { return }
        presentation = nil
        await repository.close(value)
    }

    func closeExport() async {
        guard let value = export else { return }
        export = nil
        await repository.closeExport(value)
    }

    func discardPreview() {
        cancelOpen()
        guard let value = presentation else { return }
        presentation = nil
        Task { [repository] in await repository.close(value) }
    }

    func discardTransfers() {
        cancelOpen()
        cancelExport()
        if let value = presentation {
            presentation = nil
            Task { [repository] in await repository.close(value) }
        }
        if let value = export {
            export = nil
            Task { [repository] in await repository.closeExport(value) }
        }
    }

    func cancelOpen() {
        openTask?.cancel()
        openTask = nil
        openRequest = nil
        openingFileID = nil
    }

    func cancelExport() {
        exportTask?.cancel()
        exportTask = nil
        exportRequest = nil
        exportingFileID = nil
    }

    /// Call for logout or an authenticated scope change.
    func leaveScope() async {
        cancelOpen()
        cancelExport()
        if let presentation { await repository.close(presentation) }
        if let export { await repository.closeExport(export) }
        presentation = nil
        export = nil
        files = []
        revision = nil
        nextCursor = nil
        failure = nil
        await repository.purgeDocuments()
    }

    private func loadFreshAfterSnapshotChange() async {
        do {
            let page = try await repository.files(cursor: nil)
            files = page.items
            revision = page.revision
            nextCursor = page.nextCursor
        } catch { failure = Self.message(error) }
    }

    private static func message(_ error: Error) -> String {
        if case DocumentConsumerError.unsupportedContentType = error {
            return "This file type is not available in the native preview."
        }
        if case DocumentConsumerError.contentChanged = error {
            return "The file changed while it was opening. Refresh Files and try again."
        }
        if case let DocumentConsumerError.previewFailed(message) = error { return message }
        if let apiError = error as? APIClientError, case let .server(_, envelope) = apiError {
            return envelope.message
        }
        return "The file could not be opened."
    }
}

#if DEBUG
    struct FixtureFileRepository: WorkspaceFileServing {
        private let preview = WorkspaceFile(
            id: UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1)),
            filename: "Campaign summary.pdf", contentType: "application/pdf", bytes: 4_096,
            digest: String(repeating: "0", count: 64), kind: .generated, version: 1, createdAt: 1_795_521_600_000
        )

        func files(cursor _: String?) async throws -> WorkspaceFilePage {
            WorkspaceFilePage(revision: "1", items: [preview], nextCursor: nil)
        }
        func file(id: UUID) async throws -> WorkspaceFile {
            guard id == preview.id else { throw DocumentConsumerError.invalidMetadata }
            return preview
        }

        @MainActor
        func presentation(for file: WorkspaceFile) async throws -> DocumentPresentation {
            guard file.id == preview.id else { throw DocumentConsumerError.invalidMetadata }
            let id = UUID()
            let url = FileManager.default.temporaryDirectory.appending(path: "fixture-\(id).pdf")
            let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 595, height: 842))
            try renderer.writePDF(to: url) { context in
                context.beginPage()
                ("Campaign summary" as NSString).draw(
                    at: CGPoint(x: 52, y: 52), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 28)]
                )
            }
            return DocumentPresentation(id: id, filename: file.filename, kind: .pdf, files: [url])
        }

        func close(_ presentation: DocumentPresentation) async {
            for file in presentation.files { try? FileManager.default.removeItem(at: file) }
        }
        func exportFile(_ file: WorkspaceFile) async throws -> DocumentExport {
            guard file.id == preview.id else { throw DocumentConsumerError.invalidMetadata }
            let id = UUID()
            let url = FileManager.default.temporaryDirectory.appending(path: "fixture-export-\(id).pdf")
            try Data("fixture".utf8).write(to: url)
            return DocumentExport(id: id, url: url)
        }
        func closeExport(_ export: DocumentExport) async {
            try? FileManager.default.removeItem(at: export.url)
        }
        func purgeDocuments() async {}
    }
#endif

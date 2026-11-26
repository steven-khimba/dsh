import Foundation
import Observation

@MainActor
@Observable
final class FilesModel {
    let repository: any WorkspaceFileServing
    private(set) var files: [WorkspaceFile] = []
    private(set) var revision: String?
    private(set) var nextCursor: String?
    private(set) var presentation: DocumentPresentation?
    private(set) var isLoading = false
    private(set) var openingFileID: UUID?
    private(set) var failure: String?
    private var openTask: Task<Void, Never>?
    private var openRequest: UUID?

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

    func closePresentation() async {
        guard let value = presentation else { return }
        presentation = nil
        await repository.close(value)
    }

    func discardPreview() {
        cancelOpen()
        guard let value = presentation else { return }
        presentation = nil
        Task { [repository] in await repository.close(value) }
    }

    func cancelOpen() {
        openTask?.cancel()
        openTask = nil
        openRequest = nil
        openingFileID = nil
    }

    /// Call for logout or an authenticated scope change.
    func leaveScope() async {
        cancelOpen()
        if let presentation { await repository.close(presentation) }
        presentation = nil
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
        func files(cursor _: String?) async throws -> WorkspaceFilePage {
            WorkspaceFilePage(revision: "1", items: [], nextCursor: nil)
        }
        func file(id _: UUID) async throws -> WorkspaceFile {
            throw DocumentConsumerError.invalidMetadata
        }

        func presentation(for _: WorkspaceFile) async throws -> DocumentPresentation {
            throw DocumentConsumerError.unsupportedContentType
        }

        func close(_: DocumentPresentation) async {}
        func purgeDocuments() async {}
    }
#endif

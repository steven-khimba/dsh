import Foundation
import Observation

enum ConversationResultAction {
    case preview
    case export
}

enum ConversationResultDestination: Identifiable {
    case preview(DocumentPresentation)
    case export(DocumentExport)

    var id: UUID {
        switch self {
        case let .preview(presentation): presentation.id
        case let .export(export): export.id
        }
    }

    func release(using repository: any ConversationResultServing) async {
        switch self {
        case let .preview(presentation): await repository.close(presentation)
        case let .export(export): await repository.closeExport(export)
        }
    }
}

@MainActor
@Observable
final class ConversationResultTransfer {
    private let conversationID: String
    private let repository: any ConversationResultServing
    private var requestID: UUID?
    @ObservationIgnored private var operation: Task<Void, Never>?
    private(set) var openingReferenceID: String?
    private(set) var destination: ConversationResultDestination?
    var failure: String?

    init(conversationID: String, repository: any ConversationResultServing) {
        self.conversationID = conversationID
        self.repository = repository
    }

    var isBusy: Bool { openingReferenceID != nil || destination != nil }

    func reference(for item: ConversationTimelineItem) -> ConversationResultReference? {
        guard case let .result(_, _, id, filename, type, bytes, digest, version, _, _) = item else { return nil }
        let result = ConversationResultReference(
            conversationID: conversationID, referenceID: id, filename: filename,
            contentType: type, version: version, digest: digest, bytes: bytes
        )
        return result.isValid ? result : nil
    }

    @discardableResult
    func start(_ action: ConversationResultAction, item: ConversationTimelineItem) -> Task<Void, Never>? {
        guard !isBusy, let result = reference(for: item) else { return nil }
        let request = UUID()
        requestID = request
        openingReferenceID = result.referenceID
        failure = nil
        let task = Task { [weak self, repository] in
            defer {
                if let self, requestID == request {
                    requestID = nil
                    openingReferenceID = nil
                    operation = nil
                }
            }
            do {
                let presented: ConversationResultDestination
                switch action {
                case .preview: presented = .preview(try await repository.resultPresentation(result))
                case .export: presented = .export(try await repository.exportResult(result))
                }
                guard let self, requestID == request, !Task.isCancelled else {
                    await presented.release(using: repository)
                    return
                }
                destination = presented
            } catch is CancellationError {
                // Leaving the conversation or account cancels the transfer.
            } catch {
                guard let self, requestID == request, !Task.isCancelled else { return }
                failure = Self.message(for: error)
            }
        }
        operation = task
        return task
    }

    @discardableResult
    func close() -> Task<Void, Never>? {
        operation?.cancel()
        operation = nil
        requestID = nil
        openingReferenceID = nil
        failure = nil
        guard let destination else { return nil }
        self.destination = nil
        return Task { [repository] in await destination.release(using: repository) }
    }

    private static func message(for error: Error) -> String {
        if case DocumentConsumerError.contentChanged = error {
            return "The result changed or its download could not be verified. Refresh the conversation and try again."
        }
        if case let DocumentConsumerError.previewFailed(message) = error { return message }
        return featureErrorMessage(error, fallback: "The result could not be opened.")
    }
}

import Foundation
import Observation

enum ConversationQueuePlacement: String, Codable, Sendable {
    case queued
    case steering
}

struct ConversationQueueItem: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let revision: String
    let text: String
    let placement: ConversationQueuePlacement
    let canEdit: Bool
    let canSteer: Bool
    let hasAttachments: Bool
}

struct ConversationQueuePage: Codable, Equatable, Sendable {
    let items: [ConversationQueueItem]
    let nextCursor: String?
    let available: Bool
}

enum ConversationQueueMutationKind: String, Codable, Sendable {
    case edit
    case remove
    case steer
}

struct ConversationQueueMutation: Equatable, Sendable {
    let kind: ConversationQueueMutationKind
    let itemID: String
    let expectedRevision: String
    let text: String?
}

struct ConversationQueueMutationReceipt: Decodable, Equatable, Sendable {
    let accepted: Bool
}

protocol ConversationQueueServing: Sendable {
    func queue(conversationID: String, cursor: String?) async throws -> ConversationQueuePage
    func mutateQueue(conversationID: String, mutation: ConversationQueueMutation) async throws
}

@MainActor
@Observable
final class ConversationQueueModel {
    private let conversationID: String
    private let repository: any ConversationQueueServing
    private var generation = 0
    private var closed = false
    private var loadRequest: UUID?

    private(set) var items: [ConversationQueueItem] = []
    private(set) var nextCursor: String?
    private(set) var available = true
    private(set) var hasLoaded = false
    private(set) var isLoading = false
    private(set) var isLoadingMore = false
    private(set) var mutatingItemID: String?
    private(set) var failure: String?
    private(set) var actionNotice: String?
    private(set) var isAccessUnavailable = false

    init(conversationID: String, repository: any ConversationQueueServing) {
        self.conversationID = conversationID
        self.repository = repository
    }

    func load(reset: Bool = true) async {
        guard !closed, !isAccessUnavailable, loadRequest == nil, mutatingItemID == nil else { return }
        let cursor = reset ? nil : nextCursor
        if !reset, cursor == nil { return }
        let requestGeneration = generation
        let requestID = UUID()
        loadRequest = requestID
        if reset { isLoading = true } else { isLoadingMore = true }
        failure = nil
        defer {
            if generation == requestGeneration, loadRequest == requestID {
                loadRequest = nil
                if reset { isLoading = false } else { isLoadingMore = false }
            }
        }
        do {
            let page = try await repository.queue(conversationID: conversationID, cursor: cursor)
            guard accepts(requestGeneration), loadRequest == requestID else { return }
            apply(page, reset: reset)
        } catch {
            guard accepts(requestGeneration), loadRequest == requestID else { return }
            if queueScopeWasLost(error) {
                loseAccess(message: queueErrorMessage(error, fallback: "This conversation is no longer available."))
            } else {
                failure = queueErrorMessage(error, fallback: "Pending messages could not be loaded.")
            }
        }
    }

    func edit(_ item: ConversationQueueItem, text: String) async -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard item.canEdit, !trimmed.isEmpty, trimmed.utf16.count <= 32_000 else {
            return "Enter a message of no more than 32,000 characters."
        }
        let confirmed = await mutate(item, kind: .edit, text: trimmed)
        return confirmed ? nil : actionNotice ?? failure ?? "Your edit was kept. Refresh the queue before trying again."
    }

    func remove(_ item: ConversationQueueItem) async {
        _ = await mutate(item, kind: .remove, text: nil)
    }

    func steer(_ item: ConversationQueueItem) async {
        guard item.canSteer else { return }
        _ = await mutate(item, kind: .steer, text: nil)
    }

    func close() {
        generation += 1
        closed = true
        loadRequest = nil
        items = []
        nextCursor = nil
        isLoading = false
        isLoadingMore = false
        mutatingItemID = nil
        failure = nil
        actionNotice = nil
    }

    private func mutate(
        _ item: ConversationQueueItem, kind: ConversationQueueMutationKind, text: String?
    ) async -> Bool {
        guard !closed, !isAccessUnavailable, mutatingItemID == nil, loadRequest == nil,
              items.contains(where: { $0.id == item.id && $0.revision == item.revision }) else { return false }
        let requestGeneration = generation
        mutatingItemID = item.id
        failure = nil
        actionNotice = nil
        var confirmed = false
        var refreshNotice: String?
        do {
            try await repository.mutateQueue(conversationID: conversationID, mutation: ConversationQueueMutation(
                kind: kind, itemID: item.id, expectedRevision: item.revision, text: text
            ))
            guard accepts(requestGeneration) else { return false }
            confirmed = true
        } catch {
            guard accepts(requestGeneration) else { return false }
            if queueScopeWasLost(error) {
                loseAccess(message: queueErrorMessage(error, fallback: "This conversation is no longer available."))
                return false
            }
            if queueActionWasForbidden(error) {
                actionNotice = queueErrorMessage(error, fallback: "This queue action is not authorised.")
                mutatingItemID = nil
                return false
            }
            refreshNotice = queueChanged(error)
                ? "The pending queue changed. It has been refreshed."
                : "The action outcome could not be confirmed. The queue has been refreshed without repeating it."
        }
        guard accepts(requestGeneration) else { return false }
        await refreshAfterMutation(generation: requestGeneration, notice: refreshNotice)
        return confirmed
    }

    private func refreshAfterMutation(generation requestGeneration: Int, notice: String?) async {
        do {
            let page = try await repository.queue(conversationID: conversationID, cursor: nil)
            guard accepts(requestGeneration) else { return }
            apply(page, reset: true)
            actionNotice = notice
        } catch {
            guard accepts(requestGeneration) else { return }
            if queueScopeWasLost(error) {
                loseAccess(message: queueErrorMessage(error, fallback: "This conversation is no longer available."))
                return
            }
            items = []
            nextCursor = nil
            hasLoaded = false
            actionNotice = "The pending queue could not be refreshed. Refresh it before making another change."
            failure = queueErrorMessage(error, fallback: "Pending messages could not be refreshed.")
        }
        if accepts(requestGeneration) { mutatingItemID = nil }
    }

    private func apply(_ page: ConversationQueuePage, reset: Bool) {
        available = page.available
        hasLoaded = true
        guard page.available else {
            items = []
            nextCursor = nil
            return
        }
        if reset {
            items = page.items
        } else {
            let existing = Set(items.map(\.id))
            items.append(contentsOf: page.items.filter { !existing.contains($0.id) })
        }
        nextCursor = page.nextCursor
    }

    private func accepts(_ requestGeneration: Int) -> Bool {
        !closed && generation == requestGeneration
    }

    private func loseAccess(message: String) {
        generation += 1
        isAccessUnavailable = true
        loadRequest = nil
        items = []
        nextCursor = nil
        isLoading = false
        isLoadingMore = false
        mutatingItemID = nil
        failure = message
    }
}

private func queueErrorMessage(_ error: Error, fallback: String) -> String {
    guard case let APIClientError.server(_, envelope) = error else { return fallback }
    return envelope.message
}

private func queueActionWasForbidden(_ error: Error) -> Bool {
    if case APIClientError.server(403, _) = error { return true }
    if case APIClientError.http(403) = error { return true }
    return false
}

private func queueChanged(_ error: Error) -> Bool {
    if case let APIClientError.server(status, envelope) = error {
        return status == 409 && envelope.code == "queue_changed"
    }
    return false
}

private func queueScopeWasLost(_ error: Error) -> Bool {
    switch error {
    case APIClientError.server(401, _), APIClientError.server(404, _),
         APIClientError.http(401), APIClientError.http(404),
         APIClientError.organisationMismatch, APIClientError.organisationResponseMissing:
        return true
    case let APIClientError.server(status, envelope):
        return status == 409 && ["workspace_changed", "organisation_changed"].contains(envelope.code)
    default:
        return false
    }
}

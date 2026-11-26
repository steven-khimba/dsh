import Foundation
import Observation

@MainActor
@Observable
final class SharedEmailModel {
    let service: any SharedEmailServing

    private(set) var mailboxes: [SharedMailboxAddress] = []
    private(set) var messages: [SharedMailboxMessage] = []
    private(set) var nextCursor: String?
    private(set) var selectedMailboxId: String?
    private(set) var selectedMessage: SharedMailboxMessageDetail?
    private(set) var capability: SharedEmailCapability = .loading
    private(set) var loading = false
    private(set) var loadingMore = false
    private(set) var readingMessageId: String?
    private(set) var errorMessage: String?
    private var inboxGeneration = 0

    init(service: any SharedEmailServing) {
        self.service = service
    }

    var selectedMailbox: SharedMailboxAddress? {
        mailboxes.first { $0.id == selectedMailboxId }
    }

    var reading: Bool {
        readingMessageId != nil
    }

    func load() async {
        guard !reading, !loading || capability == .loading else { return }
        let generation = beginInboxLoad()
        capability = .loading
        defer { finishInboxLoad(generation: generation) }
        do {
            let available = try await service.mailboxes()
            try checkInboxLoad(generation: generation)
            mailboxes = available
            guard let mailbox = available.first else {
                selectedMailboxId = nil
                resetInbox()
                capability = .notConfigured
                return
            }
            let mailboxId = selectedMailboxId.flatMap { id in available.contains(where: { $0.id == id }) ? id : nil }
                ?? mailbox.id
            if selectedMailboxId != mailboxId { resetInbox() }
            selectedMailboxId = mailboxId
            try await loadFirstPage(mailboxId: mailboxId, generation: generation)
            capability = .available
        } catch {
            guard inboxGeneration == generation, !Task.isCancelled, !(error is CancellationError) else { return }
            apply(error)
        }
    }

    func selectMailbox(_ id: String) async {
        guard !loading, !reading, mailboxes.contains(where: { $0.id == id }), id != selectedMailboxId else { return }
        let generation = beginInboxLoad()
        selectedMailboxId = id
        resetInbox()
        defer { finishInboxLoad(generation: generation) }
        do {
            try await loadFirstPage(mailboxId: id, generation: generation)
            capability = .available
        } catch {
            guard inboxGeneration == generation, !Task.isCancelled, !(error is CancellationError) else { return }
            apply(error)
        }
    }

    func refresh() async {
        guard !loading, !reading else { return }
        guard let id = selectedMailboxId else { await load(); return }
        let generation = beginInboxLoad()
        defer { finishInboxLoad(generation: generation) }
        do {
            try await loadFirstPage(mailboxId: id, generation: generation)
            capability = .available
        } catch {
            guard inboxGeneration == generation, !Task.isCancelled, !(error is CancellationError) else { return }
            apply(error)
        }
    }

    func loadMore() async {
        guard capability == .available, !loading, !loadingMore,
              let id = selectedMailboxId, let cursor = nextCursor else { return }
        let generation = inboxGeneration
        loadingMore = true
        errorMessage = nil
        defer { if inboxGeneration == generation { loadingMore = false } }
        do {
            let page = try await service.inbox(mailboxId: id, cursor: cursor)
            guard inboxGeneration == generation, !Task.isCancelled else { return }
            let existing = Set(messages.map(\.id))
            messages.append(contentsOf: page.messages.filter { !existing.contains($0.id) })
            nextCursor = page.nextCursor
        } catch {
            guard inboxGeneration == generation, !Task.isCancelled, !(error is CancellationError) else { return }
            apply(error)
        }
    }

    func open(_ message: SharedMailboxMessage) async {
        guard capability == .available, !loading, !reading, let mailboxId = selectedMailboxId,
              messages.contains(where: { $0.id == message.id }) else { return }
        readingMessageId = message.id
        errorMessage = nil
        defer { readingMessageId = nil }
        do {
            let detail = try await service.message(mailboxId: mailboxId, messageId: message.id)
            guard capability == .available, !Task.isCancelled else { return }
            selectedMessage = detail
        } catch {
            guard capability == .available, !Task.isCancelled, !(error is CancellationError) else { return }
            apply(error)
        }
    }

    func closeMessage() {
        selectedMessage = nil
    }

    private func beginInboxLoad() -> Int {
        inboxGeneration += 1
        loading = true
        loadingMore = false
        errorMessage = nil
        return inboxGeneration
    }

    private func finishInboxLoad(generation: Int) {
        if inboxGeneration == generation { loading = false }
    }

    private func checkInboxLoad(generation: Int) throws {
        guard inboxGeneration == generation else { throw CancellationError() }
        try Task.checkCancellation()
    }

    private func resetInbox() {
        messages = []
        nextCursor = nil
        selectedMessage = nil
    }

    private func loadFirstPage(mailboxId: String, generation: Int) async throws {
        let page = try await service.inbox(mailboxId: mailboxId, cursor: nil)
        try checkInboxLoad(generation: generation)
        messages = page.messages
        nextCursor = page.nextCursor
        selectedMessage = nil
    }

    private func apply(_ error: Error) {
        if case let APIClientError.server(status, envelope) = error, status == 403 {
            resetInbox()
            capability = .authorisationRequired
            errorMessage = envelope.message
            return
        }
        if case let APIClientError.server(status, _) = error, status == 401 {
            resetInbox()
            let message = "Sign in again to load shared email."
            capability = .unavailable(message)
            errorMessage = message
            return
        }
        if case let APIClientError.http(status) = error, status == 403 {
            resetInbox()
            capability = .authorisationRequired
            errorMessage = "Connect Microsoft 365 and grant shared email read access in Settings."
            return
        }
        if case let APIClientError.http(status) = error, status == 401 {
            resetInbox()
            let message = "Sign in again to load shared email."
            capability = .unavailable(message)
            errorMessage = message
            return
        }
        let message = sharedEmailMessage(error)
        capability = mailboxes.isEmpty ? .unavailable(message) : .available
        errorMessage = message
    }
}

private func sharedEmailMessage(_ error: Error) -> String {
    if case let APIClientError.server(_, envelope) = error { return envelope.message }
    if error is SharedEmailError { return "The shared mailbox returned an invalid response." }
    if error is AuthenticationError { return "Sign in again to load shared email." }
    return "Shared email could not be loaded. Try again."
}

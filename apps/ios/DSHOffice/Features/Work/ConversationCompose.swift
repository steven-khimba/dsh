import Foundation
import Observation

struct AIDisclosure: Decodable, Equatable {
    let version: String
    let provider: String
    let purpose: String
    let data: String
}

struct AIPreference: Decodable, Equatable {
    let disclosure: AIDisclosure?
    let consented: Bool
}

enum ConversationMessageMode: String, Codable, Sendable {
    case queue
    case steer
}

struct PendingConversationMessage: Equatable {
    let requestID: UUID
    let text: String
    let retryable: Bool
    let mode: ConversationMessageMode

    init(requestID: UUID, text: String, retryable: Bool, mode: ConversationMessageMode = .queue) {
        self.requestID = requestID
        self.text = text
        self.retryable = retryable
        self.mode = mode
    }
}

enum ConversationDraftRestoration: Equatable {
    case unavailable
    case restored(String)
    case revisionChanged
    case unauthorized
}

enum ConversationComposeError: Error, Equatable {
    case earlierMessageNeedsReview
    case retryWindowExpired
    case uncertain
    case invalidConversation
    case invalidReceipt
}

protocol ConversationComposeServing: Sendable {
    func preference() async throws -> AIPreference
    func setConsent(_ consent: Bool, version: String?) async throws -> AIPreference
    func pendingMessage(conversationID: String) async throws -> PendingConversationMessage?
    func restoreDraft(conversationID: String, sourceRevision: String?) async throws -> ConversationDraftRestoration
    func saveDraft(conversationID: String, sourceRevision: String?, text: String) async throws
    func removeDraft(conversationID: String) async throws
    func send(conversationID: String, text: String) async throws
    func retry(conversationID: String, pending: PendingConversationMessage) async throws
    func discard(conversationID: String, pending: PendingConversationMessage) async throws
    func clearDeletedConversation(conversationID: String) async throws
}

protocol ConversationSteering: Sendable {
    func steer(conversationID: String, text: String) async throws
}

extension ConversationComposeServing {
    func clearDeletedConversation(conversationID: String) async throws {
        try await removeDraft(conversationID: conversationID)
        if let pending = try await pendingMessage(conversationID: conversationID) {
            try await discard(conversationID: conversationID, pending: pending)
        }
    }
}

@MainActor
@Observable
final class ConversationComposeModel {
    let conversationID: String
    private let service: any ConversationComposeServing
    private(set) var preference: AIPreference?
    private(set) var pendingMessage: PendingConversationMessage?
    private(set) var isLoading = false
    private(set) var isSending = false
    private(set) var errorMessage: String?
    private(set) var draftStatusMessage: String?
    var draft = ""
    var isDeletionPending = false
    private var isRetired = false
    private var sourceRevision: String?
    @ObservationIgnored private var draftSaveTask: Task<Void, Never>?

    init(conversationID: String, sourceRevision: String? = nil, service: any ConversationComposeServing) {
        self.conversationID = conversationID
        self.sourceRevision = sourceRevision
        self.service = service
    }

    var canSend: Bool {
        preference?.consented == true
            && pendingMessage == nil
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && draft.utf16.count <= 32000
            && !isSending
            && !isDeletionPending
            && !isRetired
    }

    var supportsSteering: Bool { service is any ConversationSteering }

    func load() async {
        guard !isLoading, !isRetired else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            async let preference = service.preference()
            async let pending = service.pendingMessage(conversationID: conversationID)
            let values = try await (preference, pending)
            guard !isRetired else { return }
            self.preference = values.0
            pendingMessage = values.1
            if draft.isEmpty, let pendingMessage { draft = pendingMessage.text }
        } catch {
            errorMessage = message(error, fallback: "The message composer could not be loaded.")
        }
        await restoreDraftIfEligible()
    }

    func updateSourceRevision(_ revision: String?) {
        guard let revision, !revision.isEmpty else { return }
        sourceRevision = revision
    }

    func draftChanged() {
        guard !isRetired else { return }
        draftSaveTask?.cancel()
        let value = draft
        let revision = sourceRevision
        draftSaveTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(350))
                guard let self, !Task.isCancelled else { return }
                try await service.saveDraft(
                    conversationID: conversationID,
                    sourceRevision: revision,
                    text: value
                )
                guard !Task.isCancelled, draft == value else { return }
                draftStatusMessage = nil
            } catch is CancellationError {
                return
            } catch {
                guard let self, !Task.isCancelled, draft == value else { return }
                draftStatusMessage = "Couldn’t save your draft on this iPhone."
            }
        }
    }

    @discardableResult
    func persistDraftNow() async -> Bool {
        guard !isRetired else { return false }
        draftSaveTask?.cancel()
        let value = draft
        do {
            try await service.saveDraft(
                conversationID: conversationID,
                sourceRevision: sourceRevision,
                text: value
            )
            if isRetired {
                try await service.removeDraft(conversationID: conversationID)
                return false
            }
            if draft == value { draftStatusMessage = nil }
            return draft == value
        } catch {
            if draft == value, !isRetired { draftStatusMessage = "Couldn’t save your draft on this iPhone." }
            return false
        }
    }

    func retireAfterDeletion() async {
        isRetired = true
        draftSaveTask?.cancel()
        await draftSaveTask?.value
        draftSaveTask = nil
        draft = ""
        pendingMessage = nil
        draftStatusMessage = nil
    }

    func acceptDisclosure() async {
        guard let version = preference?.disclosure?.version else { return }
        await updateConsent(true, version: version)
    }

    func withdrawConsent() async {
        await updateConsent(false, version: nil)
    }

    func send(mode: ConversationMessageMode = .queue, onAccepted: @MainActor () -> Void = {}) async -> Bool {
        guard canSend, mode == .queue || supportsSteering else { return false }
        isSending = true
        errorMessage = nil
        let submittedDraft = draft
        defer { isSending = false }
        do {
            try await submit(mode: mode, text: submittedDraft)
            await settleAcceptedMessage(submittedDraft, onAccepted: onAccepted)
            return true
        } catch {
            pendingMessage = try? await service.pendingMessage(conversationID: conversationID)
            errorMessage = message(error, fallback: "The message could not be sent.")
            return false
        }
    }

    private func submit(mode: ConversationMessageMode, text: String) async throws {
        switch mode {
        case .queue:
            try await service.send(conversationID: conversationID, text: text)
        case .steer:
            guard let steering = service as? any ConversationSteering else {
                throw ConversationComposeError.invalidReceipt
            }
            try await steering.steer(conversationID: conversationID, text: text)
        }
    }

    func retry(onAccepted: @MainActor () -> Void = {}) async -> Bool {
        guard let pendingMessage, pendingMessage.retryable, !isSending, !isDeletionPending, !isRetired else {
            return false
        }
        isSending = true
        errorMessage = nil
        let submittedDraft = draft
        defer { isSending = false }
        do {
            try await service.retry(conversationID: conversationID, pending: pendingMessage)
            await settleAcceptedMessage(submittedDraft, onAccepted: onAccepted)
            return true
        } catch {
            self.pendingMessage = try? await service.pendingMessage(conversationID: conversationID)
            errorMessage = message(error, fallback: "The same message retry could not be confirmed.")
            return false
        }
    }

    private func settleAcceptedMessage(_ submittedDraft: String, onAccepted: @MainActor () -> Void) async {
        pendingMessage = nil
        guard draft == submittedDraft else {
            onAccepted()
            return
        }
        let previousSave = draftSaveTask
        previousSave?.cancel()
        draftSaveTask = nil
        draft = ""
        draftStatusMessage = nil
        onAccepted()
        await previousSave?.value
        guard draft.isEmpty else { return }
        try? await service.removeDraft(conversationID: conversationID)
    }

    func discardPendingMessage() async {
        guard let pendingMessage else { return }
        do {
            try await service.discard(conversationID: conversationID, pending: pendingMessage)
            self.pendingMessage = nil
            errorMessage = nil
        } catch {
            errorMessage = message(error, fallback: "The pending message could not be discarded.")
        }
    }

    private func updateConsent(_ consent: Bool, version: String?) async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do { preference = try await service.setConsent(consent, version: version) }
        catch { errorMessage = message(error, fallback: "Your AI preference could not be saved.") }
    }

    private func restoreDraftIfEligible() async {
        guard draft.isEmpty, pendingMessage == nil, !isRetired else { return }
        do {
            let resolution = try await service.restoreDraft(
                conversationID: conversationID,
                sourceRevision: sourceRevision
            )
            guard draft.isEmpty, pendingMessage == nil, !isRetired else { return }
            switch resolution {
            case .unavailable:
                break
            case let .restored(text):
                draft = text
                draftStatusMessage = nil
            case .revisionChanged:
                draftStatusMessage = "A saved draft was not restored because the conversation changed."
            case .unauthorized:
                draftStatusMessage = "A saved draft was removed because this conversation is no longer available."
            }
        } catch {
            draftStatusMessage = "A saved draft could not be verified while offline and was not restored."
        }
    }

    private func message(_ error: Error, fallback: String) -> String {
        switch error {
        case ConversationComposeError.uncertain:
            "The outcome could not be confirmed. Check the conversation, then retry this exact message."
        case ConversationComposeError.earlierMessageNeedsReview:
            "Review the earlier pending message before sending another."
        case ConversationComposeError.retryWindowExpired:
            "This message can no longer be retried safely. Keep the text and review the web conversation."
        case let APIClientError.server(_, envelope):
            envelope.message
        case AuthenticationError.signedOut, AuthenticationError.refreshExpired, AuthenticationError.superseded,
             APIClientError.http(status: 401):
            "Sign in again before sending this message."
        case APIClientError.http(status: 403):
            "This conversation is unavailable for sending messages."
        case APIClientError.http(status: 428), APIClientError.organisationMismatch,
             APIClientError.organisationResponseMissing:
            "Reopen the conversation in its original agency before sending this message."
        default:
            fallback
        }
    }
}

#if DEBUG
    actor FixtureConversationComposeRepository: ConversationComposeServing, ConversationSteering, NewChatDraftStoring {
        private var consented = false
        private var newChatDraft: String?
        private var drafts: [String: String] = [:]
        private let disclosure = AIDisclosure(
            version: "fixture-ai-v1",
            provider: "Fixture provider",
            purpose: "Generate answers and carry out requested workspace tasks.",
            data: "Your message and relevant workspace information may contain personal data."
        )

        func preference() async throws -> AIPreference {
            AIPreference(disclosure: disclosure, consented: consented)
        }

        func setConsent(_ consent: Bool, version: String?) async throws -> AIPreference {
            if consent, version != disclosure.version { throw ConversationComposeError.invalidReceipt }
            consented = consent
            return AIPreference(disclosure: disclosure, consented: consented)
        }

        func pendingMessage(conversationID _: String) async throws -> PendingConversationMessage? {
            nil
        }

        func restoreDraft(
            conversationID: String,
            sourceRevision _: String?
        ) async throws -> ConversationDraftRestoration {
            drafts[conversationID].map(ConversationDraftRestoration.restored) ?? .unavailable
        }

        func saveDraft(conversationID: String, sourceRevision _: String?, text: String) async throws {
            drafts[conversationID] = text
        }

        func removeDraft(conversationID: String) async throws {
            drafts[conversationID] = nil
        }

        func restoreNewChatDraft() async throws -> String? { newChatDraft }
        func saveNewChatDraft(_ text: String) async throws { newChatDraft = text }
        func attachNewChatDraft(_ text: String, to conversation: ConversationSummary) async throws {
            drafts[conversation.id] = text
            newChatDraft = nil
        }
        func send(conversationID _: String, text _: String) async throws {}
        func steer(conversationID _: String, text _: String) async throws {}
        func retry(conversationID _: String, pending _: PendingConversationMessage) async throws {}
        func discard(conversationID _: String, pending _: PendingConversationMessage) async throws {}
    }
#endif

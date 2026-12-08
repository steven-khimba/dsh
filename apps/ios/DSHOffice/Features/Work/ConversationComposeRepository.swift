import Foundation

actor LiveConversationComposeRepository: ConversationComposeServing, ConversationSteering,
    TodoConversationLaunchDraftStoring {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let userID: String
    private let organisationID: String
    private let workspaceID: String
    private let operationJournal: OperationJournal
    private let draftStore: PrivateDraftStore
    private let now: @Sendable () -> Date
    private var retiredConversationIDs: Set<String> = []

    init(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userID: String,
        organisationID: String,
        workspaceID: String,
        operationJournal: OperationJournal,
        draftStore: PrivateDraftStore,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.api = api
        self.tokens = tokens
        self.userID = userID
        self.organisationID = organisationID
        self.workspaceID = workspaceID
        self.operationJournal = operationJournal
        self.draftStore = draftStore
        self.now = now
    }

    func preference() async throws -> AIPreference {
        try await api.get(
            path: "/api/mobile/v1/preferences/ai",
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: nil
        )
    }

    func setConsent(_ consent: Bool, version: String?) async throws -> AIPreference {
        let payload: Data
        if consent {
            guard let version, !version.isEmpty else { throw ConversationComposeError.invalidReceipt }
            payload = try canonicalJSON(AIConsentAcceptance(consent: true, version: version))
        } else {
            payload = try canonicalJSON(AIConsentDecline(consent: false))
        }
        return try await api.sendJSON(
            path: "/api/mobile/v1/preferences/ai",
            method: .put,
            jsonBody: payload,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: nil
        )
    }

    func pendingMessage(conversationID: String) async throws -> PendingConversationMessage? {
        guard let operation = try await operationJournal.pending(scope: scope(conversationID)).first else {
            return nil
        }
        let request = try decode(operation)
        return PendingConversationMessage(
            requestID: operation.requestID,
            text: request.text,
            retryable: operation.retryDeadline > now(),
            mode: request.mode
        )
    }

    func restoreDraft(
        conversationID: String,
        sourceRevision: String?
    ) async throws -> ConversationDraftRestoration {
        let page = try await authorisedHistory(conversationID: conversationID)
        let revision = sourceRevision == nil ? Self.unversionedDraft : page.revision
        switch try await draftStore.restore(
            scope: draftScope(conversationID),
            currentRevision: revision,
            isAuthorized: { true }
        ) {
        case .unavailable: return .unavailable
        case .unauthorized: return .unauthorized
        case .revisionChanged: return .revisionChanged
        case let .available(draft):
            guard let value = try? JSONDecoder().decode(LocalChatDraft.self, from: draft.authoredContent) else {
                throw EncryptedFileVaultError.corruptRecord
            }
            return .restored(value.text)
        }
    }

    func saveDraft(conversationID: String, sourceRevision: String?, text: String) async throws {
        if text.isEmpty {
            try await removeDraft(conversationID: conversationID)
            return
        }
        try await draftStore.save(
            scope: draftScope(conversationID),
            baseRevision: sourceRevision ?? Self.unversionedDraft,
            authoredContent: canonicalJSON(LocalChatDraft(text: text))
        )
    }

    func installLaunchDraftIfAbsent(
        conversationID: String,
        baseRevision: String,
        text: String
    ) async throws -> TodoConversationLaunchDraftDisposition {
        guard !retiredConversationIDs.contains(conversationID),
              !conversationID.isEmpty,
              !baseRevision.isEmpty,
              !text.isEmpty,
              text.utf16.count <= 32000 else {
            throw ConversationComposeError.invalidReceipt
        }
        let history = try await authorisedHistory(conversationID: conversationID)
        guard history.revision == baseRevision,
              !retiredConversationIDs.contains(conversationID) else {
            throw ConversationComposeError.invalidReceipt
        }
        let installed = try await draftStore.installIfAbsent(
            scope: draftScope(conversationID),
            baseRevision: baseRevision,
            authoredContent: canonicalJSON(LocalChatDraft(text: text))
        )
        if retiredConversationIDs.contains(conversationID) {
            try await draftStore.remove(scope: draftScope(conversationID))
            throw ConversationComposeError.invalidConversation
        }
        return installed ? .installed : .preservedExisting
    }

    func removeDraft(conversationID: String) async throws {
        try await draftStore.remove(scope: draftScope(conversationID))
    }

    func clearDeletedConversation(conversationID: String) async throws {
        retiredConversationIDs.insert(conversationID)
        try await removeDraft(conversationID: conversationID)
        for operation in try await operationJournal.pending(scope: scope(conversationID)) {
            try await operationJournal.settle(requestID: operation.requestID)
        }
    }

    func send(conversationID: String, text: String) async throws {
        try await send(conversationID: conversationID, text: text, mode: .queue)
    }

    func steer(conversationID: String, text: String) async throws {
        try await send(conversationID: conversationID, text: text, mode: .steer)
    }

    private func send(conversationID: String, text: String, mode: ConversationMessageMode) async throws {
        if try await pendingMessage(conversationID: conversationID) != nil {
            throw ConversationComposeError.earlierMessageNeedsReview
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 32000 else {
            throw ConversationComposeError.invalidReceipt
        }
        let requestID = UUID()
        let request = NativeMessageRequest(
            requestId: requestID.uuidString.lowercased(),
            mode: mode,
            text: trimmed,
            timeZone: TimeZone.current.identifier,
            expectedWorkspaceId: workspaceID
        )
        let payload = try canonicalJSON(request)
        try await operationJournal.begin(
            scope: scope(conversationID),
            requestID: requestID,
            payload: payload,
            baseRevision: nil,
            retryDeadline: now().addingTimeInterval(28 * 24 * 60 * 60)
        )
        try await transmit(conversationID: conversationID, requestID: requestID, payload: payload)
    }

    func retry(conversationID: String, pending: PendingConversationMessage) async throws {
        let operationScope = scope(conversationID)
        guard
            let operation = try await operationJournal.pending(scope: operationScope)
                .first(where: { $0.requestID == pending.requestID }),
            operation.retryDeadline > now(),
            case .retryExact = try await operationJournal.decision(
                requestID: operation.requestID,
                scope: operationScope,
                payload: operation.payload
            )
        else {
            throw ConversationComposeError.retryWindowExpired
        }
        let request = try decode(operation)
        guard request.mode == pending.mode, request.text == pending.text else {
            throw OperationJournalError.requestIdentityConflict
        }
        try await transmit(
            conversationID: conversationID,
            requestID: operation.requestID,
            payload: operation.payload,
            retrying: true
        )
    }

    private func decode(_ operation: PendingOperation) throws -> NativeMessageRequest {
        let request = try JSONDecoder().decode(NativeMessageRequest.self, from: operation.payload)
        guard request.requestId == operation.requestID.uuidString.lowercased(),
              request.expectedWorkspaceId == nil || request.expectedWorkspaceId == workspaceID else {
            throw OperationJournalError.corruptRecord
        }
        return request
    }

    func discard(conversationID: String, pending: PendingConversationMessage) async throws {
        guard
            try await operationJournal.pending(scope: scope(conversationID))
                .contains(where: { $0.requestID == pending.requestID }) else { return }
        try await operationJournal.settle(requestID: pending.requestID)
    }

    private func transmit(conversationID: String, requestID: UUID, payload: Data, retrying: Bool = false) async throws {
        do {
            let response: NativeMessageReceipt = try await api.sendJSON(
                pathSegments: [
                    "api", "mobile", "v1", "workspace", "conversations", conversationID, "messages",
                ],
                method: .post,
                jsonBody: payload,
                authentication: .bearer(tokens.validAccessToken()),
                organisationId: organisationID
            )
            guard
                response.accepted,
                response.requestId.lowercased() == requestID.uuidString.lowercased()
            else {
                throw ConversationComposeError.invalidReceipt
            }
            try await operationJournal.settle(requestID: requestID)
        } catch {
            if case let APIClientError.server(409, envelope) = error, envelope.code == "workspace_changed" {
                throw error
            }
            if definitive(error) {
                // A rejected retry says nothing about whether the previous attempt was admitted.
                if !retrying { try await operationJournal.settle(requestID: requestID) }
                throw error
            }
            if isAccessError(error) { throw error }
            throw ConversationComposeError.uncertain
        }
    }

    private func scope(_ conversationID: String) -> OperationScope {
        OperationScope(
            userID: userID,
            organisationID: organisationID,
            workspaceID: workspaceID,
            owner: "conversation-message",
            resourceID: conversationID
        )
    }

    private func draftScope(_ conversationID: String) -> DraftScope {
        DraftScope(
            userID: userID,
            organisationID: organisationID,
            workspaceID: workspaceID,
            kind: "chat",
            resourceID: conversationID
        )
    }

    private func authorisedHistory(conversationID: String) async throws -> DraftHistoryRevision {
        let page: DraftHistoryRevision = try await api.get(
            pathSegments: [
                "api", "mobile", "v1", "workspace", "conversations", conversationID, "history",
            ],
            queryItems: [
                URLQueryItem(name: "limit", value: "1"),
                URLQueryItem(name: "expectedWorkspaceId", value: workspaceID),
            ],
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationID
        )
        guard page.conversationId == conversationID else {
            throw ConversationComposeError.invalidReceipt
        }
        return page
    }

    private func canonicalJSON(_ value: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    private func definitive(_ error: Error) -> Bool {
        if case ConversationComposeError.invalidReceipt = error { return false }
        guard case let APIClientError.server(status, envelope) = error else { return false }
        return (400 ..< 500).contains(status) && status != 408 && status != 429
            && !["prompt_unconfirmed", "request_expired", "request_receipt_invalid"].contains(envelope.code)
    }

    private func isAccessError(_ error: Error) -> Bool {
        switch error {
        case AuthenticationError.signedOut, AuthenticationError.refreshExpired, AuthenticationError.superseded,
             APIClientError.http(status: 401), APIClientError.http(status: 403), APIClientError.http(status: 428),
             APIClientError.organisationMismatch, APIClientError.organisationResponseMissing:
            true
        default:
            false
        }
    }

    private static let unversionedDraft = "native-unversioned-v1"
}

extension LiveConversationComposeRepository: NewChatDraftStoring {
    func restoreNewChatDraft() async throws -> String? {
        guard case let .available(draft) = try await draftStore.restore(
            scope: newChatDraftScope, currentRevision: "unconfirmed", isAuthorized: { true }
        ) else { return nil }
        return try JSONDecoder().decode(LocalChatDraft.self, from: draft.authoredContent).text
    }

    func saveNewChatDraft(_ text: String) async throws {
        if text.isEmpty {
            try await draftStore.remove(scope: newChatDraftScope)
        } else {
            try await draftStore.save(
                scope: newChatDraftScope, baseRevision: "unconfirmed",
                authoredContent: canonicalJSON(LocalChatDraft(text: text))
            )
        }
    }

    func attachNewChatDraft(_ text: String, to conversation: ConversationSummary) async throws {
        guard !retiredConversationIDs.contains(conversation.id) else {
            throw ConversationComposeError.invalidConversation
        }
        let scope = draftScope(conversation.id)
        let content = try canonicalJSON(LocalChatDraft(text: text))
        if !text.isEmpty {
            let installed = try await draftStore.installIfAbsent(
                scope: scope, baseRevision: conversation.revision, authoredContent: content
            )
            if !installed {
                guard case let .available(existing) = try await draftStore.restore(
                    scope: scope, currentRevision: conversation.revision, isAuthorized: { true }
                ), existing.authoredContent == content else { throw ConversationComposeError.earlierMessageNeedsReview }
            }
        }
        try await draftStore.remove(scope: newChatDraftScope)
    }

    private var newChatDraftScope: DraftScope {
        DraftScope(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID,
            kind: "new-chat", resourceID: "composer"
        )
    }
}

private struct AIConsentAcceptance: Encodable {
    let consent: Bool
    let version: String
}

private struct AIConsentDecline: Encodable {
    let consent: Bool
}

private struct NativeMessageRequest: Codable {
    let requestId: String
    let mode: ConversationMessageMode
    let text: String
    let timeZone: String?
    let expectedWorkspaceId: String?
}

private struct NativeMessageReceipt: Decodable {
    let requestId: String
    let accepted: Bool
}

private struct DraftHistoryRevision: Decodable {
    let conversationId: String
    let revision: String
}

private struct LocalChatDraft: Codable {
    let text: String
}

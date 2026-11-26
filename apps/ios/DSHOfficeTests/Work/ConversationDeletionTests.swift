@testable import DSHOffice
import Foundation
import Testing

struct ConversationDeletionTests {
    @MainActor
    @Test func discoversAnUnconfirmedDeletionAfterRestartAndRetriesOnlyAfterExplicitAction() async throws {
        let directory = DeletionTestDirectory()
        defer { directory.remove() }
        let repository = ConversationDeletionFixture(responses: [.invalidResponse])
        let journal = try directory.journal()
        let model = WorkModel(repository: repository, deletionJournal: journal)
        await model.load()
        let conversation = try #require(model.conversations.first)

        await model.deleteConversation(conversation)
        #expect(model.conversations == [conversation])
        let saved = try #require(model.pendingDeletions.first)
        #expect(saved.revision == conversation.revision)
        #expect(saved.title == conversation.title)
        let body = try JSONSerialization.jsonObject(with: saved.requestBody) as? [String: String]
        #expect(body == ["expectedRevision": conversation.revision, "expectedWorkspaceId": journal.workspaceID])
        await repository.makeAbsent()

        let restarted = WorkModel(repository: repository, deletionJournal: try directory.journal())
        await restarted.load()
        #expect(restarted.conversations.isEmpty)
        #expect(!restarted.showsInitialEmptyState)
        #expect(restarted.pendingDeletions == [saved])
        #expect(await repository.deleteRequests.count == 1)
        await restarted.retryDeletion(saved)

        let original = DeletionRequestFixture(id: conversation.id, body: saved.requestBody)
        #expect(await repository.deleteRequests == [original, original])
        #expect(restarted.pendingDeletions.isEmpty)
        #expect(try await journal.pending().isEmpty)
        #expect(restarted.showsInitialEmptyState)
    }

    @MainActor
    @Test func settlesARevisionConflictAndRequiresAnotherConfirmation() async throws {
        let directory = DeletionTestDirectory()
        defer { directory.remove() }
        let repository = ConversationDeletionFixture(responses: [
            .server(status: 409, error: .init(
                code: "revision_conflict", message: "The conversation changed.", requestId: "request", retryable: false
            )),
        ])
        let journal = try directory.journal()
        let model = WorkModel(repository: repository, deletionJournal: journal)
        await model.load()
        let original = try #require(model.conversations.first)

        await model.deleteConversation(original)
        #expect(model.conversations == [original])
        #expect(try await journal.pending().isEmpty)
        guard case .refresh? = model.deletionIssue else {
            Issue.record("Expected refresh before another delete can be confirmed")
            return
        }
        await model.load()

        #expect(await repository.deleteRequests.count == 1)
        #expect(model.conversations.first?.revision == "2")
    }

    @MainActor
    @Test func settlesOnlyAnOwnerConfirmedMissingConversation() async throws {
        let directory = DeletionTestDirectory()
        defer { directory.remove() }
        let repository = ConversationDeletionFixture(responses: [
            .http(status: 404),
            .server(status: 404, error: .init(
                code: "not_found", message: "Native access is unavailable.", requestId: "request", retryable: false
            )),
            .server(status: 404, error: .init(
                code: "conversation_unavailable", message: "Conversation unavailable.",
                requestId: "request", retryable: false
            )),
        ])
        let journal = try directory.journal()
        let model = WorkModel(repository: repository, deletionJournal: journal)
        await model.load()
        await model.deleteConversation(try #require(model.conversations.first))
        let saved = try #require(model.pendingDeletions.first)
        #expect(try await journal.pending() == [saved])
        await model.retryDeletion(saved)
        #expect(try await journal.pending() == [saved])
        await model.retryDeletion(saved)
        #expect(try await journal.pending().isEmpty)
        guard case .refresh? = model.deletionIssue else {
            Issue.record("Expected refresh after the owner confirmed the conversation was unavailable")
            return
        }
    }

    @MainActor
    @Test func retainsAcknowledgedDeletionWhenLocalCleanupFailsAndCanRecoverAfterRestart() async throws {
        let directory = DeletionTestDirectory()
        defer { directory.remove() }
        let repository = ConversationDeletionFixture(responses: [])
        let composer = ConversationDeletionComposeFixture(failFirstCleanup: true)
        let journal = try directory.journal()
        let model = WorkModel(repository: repository, composeRepository: composer, deletionJournal: journal)
        await model.load()
        let conversation = try #require(model.conversations.first)
        #expect(model.composeModel(for: conversation.id) != nil)

        await model.deleteConversation(conversation)
        #expect(model.conversations.isEmpty)
        #expect(model.composeModel(for: conversation.id) == nil)
        #expect(await composer.cleared == [conversation.id])
        let saved = try #require(model.pendingDeletions.first)

        let restarted = WorkModel(
            repository: repository, composeRepository: composer, deletionJournal: try directory.journal()
        )
        await restarted.load()
        #expect(restarted.pendingDeletions == [saved])
        await restarted.retryDeletion(saved)

        #expect(await repository.deleteRequests.count == 2)
        #expect(await composer.cleared == [conversation.id, conversation.id])
        #expect(try await journal.pending().isEmpty)
    }

    @MainActor
    @Test func blocksDeletionIfIntentionCannotBePersisted() async throws {
        let directory = DeletionTestDirectory()
        defer { directory.remove() }
        let repository = ConversationDeletionFixture(responses: [])
        let journal = try directory.journal(maximumStorageBytes: 1)
        let model = WorkModel(repository: repository, deletionJournal: journal)
        await model.load()
        let conversation = try #require(model.conversations.first)

        await model.deleteConversation(conversation)

        #expect(await repository.deleteRequests.isEmpty)
        #expect(model.conversations == [conversation])
        #expect(model.pendingDeletions.isEmpty)
        guard case .notice? = model.deletionIssue else {
            Issue.record("Expected a local storage failure")
            return
        }
    }

    @MainActor
    @Test func discoversAndVerifiesOnlyTheExactAccountAndWorkspaceScope() async throws {
        let directory = DeletionTestDirectory()
        defer { directory.remove() }
        let repository = ConversationDeletionFixture(responses: [.invalidResponse])
        let owner = WorkModel(repository: repository, deletionJournal: try directory.journal())
        await owner.load()
        await owner.deleteConversation(try #require(owner.conversations.first))
        let saved = try #require(owner.pendingDeletions.first)

        for other in [
            try directory.journal(userID: "other-user"),
            try directory.journal(organisationID: "other-org"),
            try directory.journal(workspaceID: String(repeating: "b", count: 32)),
        ] {
            let model = WorkModel(repository: repository, deletionJournal: other)
            await model.load()
            #expect(model.pendingDeletions.isEmpty)
            await model.retryDeletion(saved)
        }

        #expect(await repository.deleteRequests.count == 1)
        #expect(try await directory.journal().pending() == [saved])
    }
}

private struct DeletionRequestFixture: Equatable {
    let id: String
    let body: Data
}

private actor ConversationDeletionFixture: ConversationServing, ConversationHistoryServing, ConversationDeleting {
    private var responses: [APIClientError]
    private var absent = false
    private(set) var deleteRequests: [DeletionRequestFixture] = []

    init(responses: [APIClientError]) {
        self.responses = responses
    }

    func makeAbsent() { absent = true }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        ConversationPage(items: absent ? [] : [.init(
            id: "work-1", title: "Campaign", createdAt: 0,
            eventCount: deleteRequests.count + 1, revision: String(deleteRequests.count + 1)
        )], nextCursor: nil)
    }

    func history(conversationId _: String, before _: Int?) async throws -> ConversationHistoryPage {
        throw APIClientError.invalidResponse
    }

    func deleteConversation(id: String, requestBody: Data) async throws {
        deleteRequests.append(.init(id: id, body: requestBody))
        if !responses.isEmpty { throw responses.removeFirst() }
        absent = true
    }
}

private struct DeletionTestDirectory {
    let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    func journal(
        userID: String = "user",
        organisationID: String = "org",
        workspaceID: String = String(repeating: "a", count: 32),
        maximumStorageBytes: Int = 2 * 1024 * 1024
    ) throws -> ConversationDeletionJournal {
        ConversationDeletionJournal(
            journal: try OperationJournal(
                directory: url, keyStore: DeletionTestKeyStore(), maximumStorageBytes: maximumStorageBytes
            ),
            userID: userID, organisationID: organisationID, workspaceID: workspaceID
        )
    }

    func remove() { try? FileManager.default.removeItem(at: url) }
}

private struct DeletionTestKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data { Data(repeating: 7, count: 32) }
}

private actor ConversationDeletionComposeFixture: ConversationComposeServing {
    let failFirstCleanup: Bool
    private(set) var cleared: [String] = []

    init(failFirstCleanup: Bool) { self.failFirstCleanup = failFirstCleanup }

    func preference() async throws -> AIPreference { AIPreference(disclosure: nil, consented: false) }
    func setConsent(_: Bool, version _: String?) async throws -> AIPreference { try await preference() }
    func pendingMessage(conversationID _: String) async throws -> PendingConversationMessage? { nil }
    func restoreDraft(
        conversationID _: String,
        sourceRevision _: String?
    ) async throws -> ConversationDraftRestoration {
        .unavailable
    }
    func saveDraft(conversationID _: String, sourceRevision _: String?, text _: String) async throws {}
    func removeDraft(conversationID _: String) async throws {}
    func send(conversationID _: String, text _: String) async throws {}
    func retry(conversationID _: String, pending _: PendingConversationMessage) async throws {}
    func discard(conversationID _: String, pending _: PendingConversationMessage) async throws {}

    func clearDeletedConversation(conversationID: String) async throws {
        cleared.append(conversationID)
        if failFirstCleanup, cleared.count == 1 { throw EncryptedFileVaultError.storageFull }
    }
}

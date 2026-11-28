@testable import DSHOffice
import Foundation
import Testing

struct ConversationCreationTests {
    @MainActor
    @Test func restoresUnconfirmedChatDraftAndRetriesTheOriginalRequest() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let conversation = ownedConversation(eventCount: 0)
        let service = ConversationCreationFixture(outcomes: [.failure(.invalidResponse), .success(conversation)])
        let journal = try storage.journal()
        let compose = try storage.composer(journal)
        let model = WorkModel(repository: service, composeRepository: compose, creationJournal: journal)
        await model.load()
        #expect(await model.openNewChat(allowRetry: false) == nil)

        model.newChatDraft.update("Prepare a vendor update")
        await model.newChatDraft.flush()
        let saved = try #require(model.pendingCreation)
        let restarted = WorkModel(
            repository: service, composeRepository: try storage.composer(journal),
            creationJournal: try storage.journal()
        )
        await restarted.load()
        #expect(await restarted.openNewChat(allowRetry: false) == nil)
        #expect(restarted.newChatDraft.text == "Prepare a vendor update")
        #expect(await service.requests == [saved.requestBody])

        #expect(await restarted.openNewChat(allowRetry: true) == conversation)
        #expect(await service.requests == [saved.requestBody, saved.requestBody])
        #expect(restarted.composeModel(for: conversation.id)?.draft == "Prepare a vendor update")
        #expect(restarted.newChatDraft.text.isEmpty)
        #expect(try await compose.restoreNewChatDraft() == nil)
        #expect(try await journal.pending() == nil)
    }

    @MainActor
    @Test func recoversTheExactCreateRequestAfterRestartAndReturnsTheOwnerConversation() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let confirmed = ownedConversation(eventCount: 0)
        let service = ConversationCreationFixture(outcomes: [
            .failure(.invalidResponse), .success(confirmed),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()
        #expect(model.showsInitialEmptyState)
        #expect(model.canCreateConversation)
        #expect(await model.createConversation() == nil)
        #expect(model.conversations.isEmpty)
        let saved = try #require(model.pendingCreation)
        let body = try JSONSerialization.jsonObject(with: saved.requestBody) as? [String: String]
        #expect(body == ["requestId": saved.id.uuidString.lowercased(), "expectedWorkspaceId": journal.workspaceID])

        let restarted = WorkModel(repository: service, creationJournal: try storage.journal())
        await restarted.load()
        #expect(restarted.pendingCreation == saved)
        #expect(!restarted.showsInitialEmptyState)
        #expect(!restarted.canCreateConversation)
        #expect(await restarted.createConversation() == nil)
        #expect(await service.requests.count == 1)

        #expect(await restarted.retryCreation(saved) == confirmed)
        #expect(await service.requests == [saved.requestBody, saved.requestBody])
        #expect(restarted.conversations == [confirmed])
        #expect(try await journal.pending() == nil)
    }

    @MainActor
    @Test func settlesOnlyTheExactOwnersDeletedConversationResponse() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let service = ConversationCreationFixture(outcomes: [
            .failure(.http(status: 410)),
            .failure(creationError(status: 410, code: "unavailable")),
            .failure(creationError(status: 410, code: "conversation_deleted")),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()
        #expect(await model.createConversation() == nil)
        let saved = try #require(model.pendingCreation)
        #expect(await model.retryCreation(saved) == nil)
        #expect(try await journal.pending() == saved)
        #expect(await model.retryCreation(saved) == nil)
        #expect(try await journal.pending() == nil)
        #expect(model.conversations.isEmpty)
        #expect(model.canCreateConversation)
        #expect(await service.requests == Array(repeating: saved.requestBody, count: 3))
    }

    @MainActor
    @Test func skipsTransmissionWhenCreationCannotBePersistedOrIsFromAnotherWorkspace() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let service = ConversationCreationFixture(outcomes: [.failure(.invalidResponse)])
        let blocked = WorkModel(repository: service, creationJournal: try storage.journal(maximumStorageBytes: 1))
        await blocked.load()
        #expect(await blocked.createConversation() == nil)
        #expect(await service.requests.isEmpty)

        let journal = try storage.journal()
        let original = WorkModel(repository: service, creationJournal: journal)
        await original.load()
        #expect(await original.createConversation() == nil)
        let saved = try #require(original.pendingCreation)
        let changed = WorkModel(
            repository: service, creationJournal: try storage.journal(workspaceID: String(repeating: "b", count: 32))
        )
        await changed.load()
        #expect(changed.pendingCreation == nil)
        #expect(await changed.retryCreation(saved) == nil)
        #expect(await service.requests == [saved.requestBody])
        #expect(try await journal.pending() == saved)
    }

    @MainActor
    @Test func preservesTheNewerDirectorySnapshotOnExactReplay() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let confirmed = ownedConversation(eventCount: 4)
        let service = ConversationCreationFixture(outcomes: [
            .failure(.invalidResponse), .success(ownedConversation(eventCount: 0)),
        ])
        let model = WorkModel(repository: service, creationJournal: try storage.journal())
        await model.load()
        #expect(await model.createConversation() == nil)
        let saved = try #require(model.pendingCreation)
        await service.setConversations([confirmed])
        await model.load()

        #expect(await model.retryCreation(saved) == confirmed)
        #expect(model.conversations == [confirmed])
        #expect(model.pendingCreation == nil)
    }

    @MainActor
    @Test func keepsTheRequestWhenTheOwnerReceiptCannotOpenAConversation() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let invalid = ConversationSummary(
            id: "other/route", title: "Unrelated", createdAt: 0, eventCount: 0, revision: "0"
        )
        let service = ConversationCreationFixture(outcomes: [.success(invalid)])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()

        #expect(await model.createConversation() == nil)
        #expect(try await journal.pending() != nil)
        #expect(model.conversations.isEmpty)
    }

    @MainActor
    @Test func recoversTheExactPropertyBoundRequestAndVerifiesItsReviewedRevision() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let confirmed = ownedConversation(eventCount: 0)
        let service = ConversationCreationFixture(outcomes: [.failure(.invalidResponse), .success(confirmed)])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()

        #expect(await model.createPropertyConversation(propertyId: "crm-property-1", revision: 7) == nil)
        let stored = try await journal.pendingProperties()
        let pending = try #require(stored.first)
        let body = try #require(JSONSerialization.jsonObject(with: pending.requestBody) as? [String: Any])
        #expect(body["requestId"] as? String == pending.id.uuidString.lowercased())
        #expect(body["expectedWorkspaceId"] as? String == journal.workspaceID)
        #expect(body["propertyId"] as? String == "crm-property-1")
        #expect(body["expectedPropertyRevision"] as? Int == 7)
        #expect(model.pendingCreation == nil)

        let restarted = WorkModel(repository: service, creationJournal: try storage.journal())
        await restarted.load()
        #expect(restarted.pendingPropertyConversations == [pending])
        #expect(!restarted.showsInitialEmptyState)
        restarted.offerCreationRetry(pending)
        #expect(await restarted.retryCreation(pending) == confirmed)
        #expect(restarted.pendingPropertyConversations.isEmpty)
        #expect(await service.propertyRequests == [pending.requestBody, pending.requestBody])
        #expect(try await journal.pendingProperties().isEmpty)

        try await restarted.verifyPropertyContext(propertyId: "crm-property-1", revision: 7)
        #expect(await service.verifications == [ConversationPropertyContext(
            propertyId: "crm-property-1", propertyRevision: 7
        )])
    }

    @MainActor
    @Test func settlesAPropertyRequestRejectedForAChangedCRMRevision() async throws {
        let storage = CreationTestDirectory()
        defer { storage.remove() }
        let service = ConversationCreationFixture(outcomes: [
            .failure(creationError(status: 409, code: "property_context_changed")),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()

        #expect(await model.createPropertyConversation(propertyId: "crm-property-1", revision: 7) == nil)
        #expect(try await journal.pendingProperties().isEmpty)
        #expect(model.creationIssue?.message == "property_context_changed")
    }

    private func ownedConversation(eventCount: Int) -> ConversationSummary {
        ConversationSummary(
            id: "ios-" + String(repeating: "w", count: 43),
            title: eventCount == 0 ? "Untitled conversation" : "Working",
            createdAt: 1, eventCount: eventCount, revision: String(eventCount)
        )
    }
}

private func creationError(status: Int, code: String) -> APIClientError {
    .server(status: status, error: .init(code: code, message: code, requestId: "request", retryable: false))
}

private actor ConversationCreationFixture: ConversationServing, ConversationHistoryServing, ConversationCreating,
    PropertyConversationCreating {
    private var outcomes: [Result<ConversationSummary, APIClientError>]
    private(set) var requests: [Data] = []
    private(set) var propertyRequests: [Data] = []
    private(set) var verifications: [ConversationPropertyContext] = []
    private var items: [ConversationSummary] = []

    init(outcomes: [Result<ConversationSummary, APIClientError>]) {
        self.outcomes = outcomes
    }

    func setConversations(_ values: [ConversationSummary]) { items = values }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        ConversationPage(items: items, nextCursor: nil)
    }

    func history(conversationId _: String, before _: Int?) async throws -> ConversationHistoryPage {
        throw APIClientError.invalidResponse
    }

    func createConversation(requestBody: Data) async throws -> ConversationSummary {
        requests.append(requestBody)
        guard !outcomes.isEmpty else { throw APIClientError.invalidResponse }
        return try outcomes.removeFirst().get()
    }

    func createPropertyConversation(requestBody: Data) async throws -> ConversationSummary {
        propertyRequests.append(requestBody)
        guard !outcomes.isEmpty else { throw APIClientError.invalidResponse }
        return try outcomes.removeFirst().get()
    }

    func verifyPropertyContext(propertyId: String, revision: Int) async throws {
        verifications.append(ConversationPropertyContext(propertyId: propertyId, propertyRevision: revision))
    }
}

private struct CreationTestDirectory {
    let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    func journal(
        workspaceID: String = String(repeating: "a", count: 32),
        maximumStorageBytes: Int = 2 * 1024 * 1024
    ) throws -> ConversationCreationJournal {
        ConversationCreationJournal(
            journal: try OperationJournal(
                directory: url, keyStore: CreationTestKeyStore(), maximumStorageBytes: maximumStorageBytes
            ),
            userID: "user", organisationID: "org", workspaceID: workspaceID
        )
    }

    func composer(_ creation: ConversationCreationJournal) throws -> LiveConversationComposeRepository {
        let url = try #require(URL(string: "https://office.example"))
        return try LiveConversationComposeRepository(
            api: APIClient(baseURL: url), tokens: CreationTestTokens(), userID: creation.userID,
            organisationID: creation.organisationID, workspaceID: creation.workspaceID,
            operationJournal: creation.journal,
            draftStore: PrivateDraftStore(
                directory: self.url.appending(path: "drafts", directoryHint: .isDirectory),
                keyStore: CreationTestKeyStore()
            )
        )
    }

    func remove() { try? FileManager.default.removeItem(at: url) }
}

private struct CreationTestTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "test-token" }
}

private struct CreationTestKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data { Data(repeating: 7, count: 32) }
}

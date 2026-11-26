@testable import DSHOffice
import Foundation
import Testing

struct ConversationForkTests {
    @MainActor
    @Test func retriesTheExactSourceAndRevisionAfterRestartAndPreservesTheOriginal() async throws {
        let storage = ForkTestDirectory()
        defer { storage.remove() }
        let source = sourceConversation()
        let child = forkedConversation()
        let service = ForkFixture(source: source, outcomes: [.failure(.invalidResponse), .success(child)])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()
        #expect(model.canForkConversation(source))
        #expect(await model.forkConversation(source) == nil)
        #expect(model.conversations == [source])

        let saved = try #require(model.pendingForks.first)
        let body = try JSONSerialization.jsonObject(with: saved.requestBody) as? [String: String]
        #expect(body == [
            "requestId": saved.id.uuidString.lowercased(), "expectedWorkspaceId": journal.workspaceID,
            "expectedRevision": source.revision,
        ])
        #expect(saved.source?.id == source.id)
        #expect(saved.source?.title == source.title)
        #expect(model.pendingCreation == nil)

        let restarted = WorkModel(repository: service, creationJournal: try storage.journal())
        await restarted.load()
        #expect(restarted.pendingForks == [saved])
        #expect(!restarted.canForkConversation(source))
        #expect(await service.requests.count == 1)
        #expect(await restarted.retryCreation(saved) == child)

        let exact = ForkTransportRequest(sourceID: source.id, body: saved.requestBody)
        #expect(await service.requests == [exact, exact])
        #expect(restarted.conversations == [child, source])
        #expect(try await journal.pendingForks().isEmpty)
    }

    @MainActor
    @Test func aRevisionConflictRefreshesTheSourceAndNeedsAnotherExplicitFork() async throws {
        let storage = ForkTestDirectory()
        defer { storage.remove() }
        let source = sourceConversation()
        let latest = sourceConversation(revision: 8)
        let child = forkedConversation()
        let service = ForkFixture(source: source, outcomes: [
            .failure(forkError(status: 409, code: "revision_conflict")), .success(child),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()
        #expect(await model.forkConversation(source) == nil)
        guard case let .refreshFork(rejected, _)? = model.creationIssue else {
            Issue.record("Expected a fork revision conflict")
            return
        }
        #expect(rejected.id == source.id)
        #expect(try await journal.pendingForks().isEmpty)

        await service.setSource(latest)
        let refreshed = try #require(await model.refreshConversationForFork(rejected))
        #expect(refreshed == latest)
        #expect(await service.requests.count == 1)
        #expect(await model.forkConversation(refreshed) == child)

        let requests = await service.requests
        let initial = try JSONSerialization.jsonObject(with: #require(requests.first?.body)) as? [String: String]
        let fresh = try JSONSerialization.jsonObject(with: #require(requests.last?.body)) as? [String: String]
        #expect(requests.count == 2)
        #expect(initial?["requestId"] != fresh?["requestId"])
        #expect(fresh?["expectedRevision"] == latest.revision)
    }

    @MainActor
    @Test func emptySourcesCannotForkAndDefinitiveOwnerRejectionsDoNotLeavePendingRequests() async throws {
        let storage = ForkTestDirectory()
        defer { storage.remove() }
        let source = sourceConversation()
        let service = ForkFixture(source: source, outcomes: [
            .failure(forkError(status: 409, code: "fork_unavailable")),
            .failure(forkError(status: 404, code: "conversation_unavailable")),
            .failure(forkError(status: 410, code: "conversation_deleted")),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()
        let empty = sourceConversation(revision: 0)
        #expect(!model.canForkConversation(empty))
        #expect(await model.forkConversation(empty) == nil)
        #expect(await service.requests.isEmpty)

        for _ in 0..<3 {
            #expect(await model.forkConversation(source) == nil)
            #expect(try await journal.pendingForks().isEmpty)
        }
        #expect(await service.requests.count == 3)
        #expect(model.conversations == [source])
    }

    @MainActor
    @Test func anUnscopedErrorAndSourceReceiptKeepTheRequestRecoverable() async throws {
        let storage = ForkTestDirectory()
        defer { storage.remove() }
        let source = sourceConversation()
        let service = ForkFixture(source: source, outcomes: [
            .failure(.http(status: 404)),
            .success(source),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, creationJournal: journal)
        await model.load()
        #expect(await model.forkConversation(source) == nil)
        let original = try #require(model.pendingForks.first)
        #expect(await model.retryCreation(original) == nil)
        #expect(try await journal.pendingForks() == [original])
        #expect(model.conversations == [source])
    }

    @MainActor
    @Test func forkJournalDoesNotMixSourcesWorkspacesOrNewConversationRequests() async throws {
        let storage = ForkTestDirectory()
        defer { storage.remove() }
        let source = sourceConversation()
        let journal = try storage.journal()
        let pending = try await journal.beginFork(source)
        let new = try await journal.begin()
        #expect(try await journal.pending() == new)
        #expect(try await journal.pendingForks() == [pending])

        let different = try storage.journal(workspaceID: String(repeating: "b", count: 32))
        let service = ForkFixture(source: source, outcomes: [])
        let model = WorkModel(repository: service, creationJournal: different)
        await model.load()
        #expect(await model.retryCreation(pending) == nil)
        #expect(await service.requests.isEmpty)

        let other = ConversationForkSource(id: "other", title: source.title, revision: source.revision)
        let mismatched = PendingConversationCreation(id: pending.id, requestBody: pending.requestBody, source: other)
        await #expect(throws: OperationJournalError.requestIdentityConflict) {
            try await journal.verify(mismatched)
        }
    }

    private func sourceConversation(revision: Int = 5) -> ConversationSummary {
        ConversationSummary(
            id: "ios-" + String(repeating: "s", count: 43), title: "Original",
            createdAt: 5, eventCount: revision, revision: String(revision)
        )
    }

    private func forkedConversation() -> ConversationSummary {
        ConversationSummary(
            id: "ios-" + String(repeating: "f", count: 43), title: "Fork of Original",
            createdAt: 6, eventCount: 3, revision: "3"
        )
    }
}

private func forkError(status: Int, code: String) -> APIClientError {
    .server(status: status, error: .init(code: code, message: code, requestId: "fork", retryable: false))
}

private struct ForkTransportRequest: Equatable {
    let sourceID: String
    let body: Data
}

private actor ForkFixture: ConversationServing, ConversationHistoryServing, ConversationForking {
    private var source: ConversationSummary
    private var outcomes: [Result<ConversationSummary, APIClientError>]
    private(set) var requests: [ForkTransportRequest] = []

    init(source: ConversationSummary, outcomes: [Result<ConversationSummary, APIClientError>]) {
        self.source = source
        self.outcomes = outcomes
    }

    func setSource(_ value: ConversationSummary) { source = value }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        ConversationPage(items: [source], nextCursor: nil)
    }

    func history(conversationId _: String, before _: Int?) async throws -> ConversationHistoryPage {
        throw APIClientError.invalidResponse
    }

    func forkConversation(sourceID: String, requestBody: Data) async throws -> ConversationSummary {
        requests.append(.init(sourceID: sourceID, body: requestBody))
        guard !outcomes.isEmpty else { throw APIClientError.invalidResponse }
        return try outcomes.removeFirst().get()
    }
}

private struct ForkTestDirectory {
    let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    func journal(workspaceID: String = String(repeating: "a", count: 32)) throws -> ConversationCreationJournal {
        ConversationCreationJournal(
            journal: try OperationJournal(directory: url, keyStore: ForkTestKeyStore()),
            userID: "user", organisationID: "org", workspaceID: workspaceID
        )
    }

    func remove() { try? FileManager.default.removeItem(at: url) }
}

private struct ForkTestKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data { Data(repeating: 7, count: 32) }
}

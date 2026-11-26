@testable import DSHOffice
import Foundation
import Testing

struct ConversationRenameTests {
    @MainActor
    @Test func refreshingAConflictAddsAConversationThatNowMatchesTheSearch() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [.failure(renameError(status: 409, code: "revision_conflict"))])
        let model = WorkModel(repository: service, renameJournal: try storage.journal())
        await model.load()
        let original = try #require(model.conversations.first)
        await model.renameConversation(original, title: "My campaign")
        guard case let .refresh(rejected, _)? = model.renameIssue else {
            Issue.record("Expected a revision conflict")
            return
        }
        model.searchText = "campaign"
        await model.search()
        #expect(model.displayedConversations.isEmpty)

        await service.setCurrent(title: "Current campaign", revision: 8)
        let refreshed = try #require(await model.refreshConversationForRename(rejected))

        #expect(model.displayedConversations == [refreshed])
        #expect(refreshed.title == "Current campaign")
        #expect(model.nextCursor == nil)
    }

    @MainActor
    @Test func confirmedRenameRetryAddsAMatchingConversationMissingFromSearch() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [
            .failure(renameError(status: 503, code: "rename_unconfirmed")),
            .success(.init(id: "work-1", title: "My campaign", revision: "6")),
        ])
        let model = WorkModel(repository: service, renameJournal: try storage.journal())
        await model.load()
        let original = try #require(model.conversations.first)
        await model.renameConversation(original, title: "My campaign")
        let pending = try #require(model.pendingRenames.first)
        model.searchText = "campaign"
        await model.search()
        #expect(model.displayedConversations.isEmpty)

        await model.retryRename(pending)

        #expect(model.displayedConversations.map(\.title) == ["My campaign"])
        #expect(model.pendingRenames.isEmpty)
    }

    @MainActor
    @Test func retriesTheSavedTitleAfterRestartAndShowsTheCurrentOwnerReceipt() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [
            .failure(renameError(status: 503, code: "rename_unconfirmed")),
            .success(.init(id: "work-1", title: "A later title", revision: "7")),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, renameJournal: journal)
        await model.load()
        let original = try #require(model.conversations.first)
        let authoredTitle = "  Campaign 🏠 "
        await model.renameConversation(original, title: authoredTitle)

        #expect(model.conversations == [original])
        let saved = try #require(model.pendingRenames.first)
        let body = try JSONSerialization.jsonObject(with: saved.requestBody) as? [String: String]
        #expect(body == [
            "title": authoredTitle, "expectedRevision": original.revision, "expectedWorkspaceId": journal.workspaceID,
        ])
        let restarted = WorkModel(repository: service, renameJournal: try storage.journal())
        await restarted.load()
        #expect(restarted.pendingRenames == [saved])
        #expect(await service.requests.count == 1)
        await restarted.retryRename(saved)

        let expected = RenameTransportRequest(id: original.id, body: saved.requestBody)
        #expect(await service.requests == [expected, expected])
        #expect(restarted.conversations.first?.title == "A later title")
        #expect(restarted.conversations.first?.revision == "7")
        #expect(restarted.conversations.first?.eventCount == 7)
        #expect(try await journal.pending().isEmpty)
    }

    @MainActor
    @Test func keepsTheProposedTitleAvailableAfterConflictAndRequiresAFreshConfirmation() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [
            .failure(renameError(status: 409, code: "revision_conflict")),
            .success(.init(id: "work-1", title: "My campaign", revision: "9")),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, renameJournal: journal)
        await model.load()
        let original = try #require(model.conversations.first)
        await model.renameConversation(original, title: "My campaign")
        guard case let .refresh(rejected, _)? = model.renameIssue else {
            Issue.record("Expected conflict feedback with the proposed title")
            return
        }
        #expect(rejected.title == "My campaign")
        #expect(try await journal.pending().isEmpty)

        await service.setCurrent(title: "Concurrent title", revision: 8)
        await model.load()
        #expect(await service.requests.count == 1)
        let fresh = try #require(model.conversations.first)
        #expect(fresh.revision == "8")
        await model.renameConversation(fresh, title: rejected.title)

        let requests = await service.requests
        let body = try JSONSerialization.jsonObject(with: #require(requests.last?.body)) as? [String: String]
        #expect(requests.count == 2)
        #expect(body?["expectedRevision"] == "8")
        #expect(model.conversations.first?.title == "My campaign")
    }

    @MainActor
    @Test func refreshFindsTheConflictOnALaterPageAndKeepsTheTitleIfTheSearchEndsFirst() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [.failure(renameError(status: 409, code: "revision_conflict"))])
        let model = WorkModel(repository: service, renameJournal: try storage.journal())
        await model.load()
        let original = try #require(model.conversations.first)
        await model.renameConversation(original, title: "Preserve my proposal")
        guard case let .refresh(rejected, _)? = model.renameIssue else {
            Issue.record("Expected a revision conflict")
            return
        }

        await service.setCurrent(title: "Updated elsewhere", revision: 8)
        await service.setLeadingPages(10)
        let before = await service.pageRequests
        #expect(await model.refreshConversationForRename(rejected) == nil)
        #expect(await service.pageRequests == before + 10)
        #expect(model.proposedRenameTitle(for: original.id) == "Preserve my proposal")

        await service.setLeadingPages(2)
        let refreshed = try #require(await model.refreshConversationForRename(rejected))
        #expect(refreshed.id == original.id)
        #expect(refreshed.revision == "8")
        #expect(refreshed.title == "Updated elsewhere")
        #expect(model.proposedRenameTitle(for: original.id) == rejected.title)
        #expect(model.renameIssue == nil)
        #expect(await service.requests.count == 1)
    }

    @MainActor
    @Test func retainsTheOriginalWorkspaceIntentAndDoesNotRetryItInAnotherScope() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [.failure(renameError(status: 409, code: "workspace_changed"))])
        let originJournal = try storage.journal()
        let model = WorkModel(repository: service, renameJournal: originJournal)
        await model.load()
        await model.renameConversation(try #require(model.conversations.first), title: "Keep this")
        let saved = try #require(model.pendingRenames.first)

        let different = WorkModel(
            repository: service, renameJournal: try storage.journal(workspaceID: String(repeating: "b", count: 32))
        )
        await different.load()
        #expect(different.pendingRenames.isEmpty)
        await different.retryRename(saved)

        #expect(await service.requests.count == 1)
        #expect(try await originJournal.pending() == [saved])
    }

    @MainActor
    @Test func rejectsAnUnrelatedReceiptAndRetainsTheExactIntent() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [.success(.init(id: "other", title: "New title", revision: "6"))])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, renameJournal: journal)
        await model.load()
        let original = try #require(model.conversations.first)
        await model.renameConversation(original, title: "New title")

        #expect(model.conversations == [original])
        #expect(try await journal.pending().count == 1)
        guard case .retry? = model.renameIssue else {
            Issue.record("Expected the malformed acknowledgement to be unconfirmed")
            return
        }
    }

    @MainActor
    @Test func settlesDefinitiveRejectionsAndOffersToEditAnInvalidTitle() async throws {
        let storage = RenameTestDirectory()
        defer { storage.remove() }
        let service = RenameFixture(outcomes: [
            .failure(renameError(status: 400, code: "invalid_title")),
            .failure(renameError(status: 409, code: "conversation_history_limit")),
        ])
        let journal = try storage.journal()
        let model = WorkModel(repository: service, renameJournal: journal)
        await model.load()
        let original = try #require(model.conversations.first)
        await model.renameConversation(original, title: "Title the owner rejects")
        guard case let .draft(conversation, title, _)? = model.renameIssue else {
            Issue.record("Expected the proposed title to be available for correction")
            return
        }
        #expect(conversation == original)
        #expect(title == "Title the owner rejects")
        #expect(try await journal.pending().isEmpty)
        await model.renameConversation(conversation, title: "Corrected")

        #expect(try await journal.pending().isEmpty)
        #expect(model.conversations == [original])
    }

    @Test func countsTheTitleLimitInUTF16CodeUnits() {
        #expect(ConversationRenameJournal.isValidTitle(String(repeating: "🏠", count: 256)))
        #expect(!ConversationRenameJournal.isValidTitle(String(repeating: "🏠", count: 257)))
        #expect(!ConversationRenameJournal.isValidTitle(" \n "))
    }
}

private func renameError(status: Int, code: String) -> APIClientError {
    .server(status: status, error: .init(code: code, message: code, requestId: "request", retryable: status == 503))
}

private struct RenameTransportRequest: Equatable {
    let id: String
    let body: Data
}

private actor RenameFixture: ConversationServing, ConversationHistoryServing, ConversationRenaming {
    private var outcomes: [Result<ConversationRenameReceipt, APIClientError>]
    private(set) var requests: [RenameTransportRequest] = []
    private(set) var pageRequests = 0
    private var title = "Original conversation"
    private var revision = 5
    private var leadingPages = 0

    init(outcomes: [Result<ConversationRenameReceipt, APIClientError>]) {
        self.outcomes = outcomes
    }

    func setCurrent(title: String, revision: Int) {
        self.title = title
        self.revision = revision
    }

    func setLeadingPages(_ count: Int) { leadingPages = count }

    func conversations(cursor: String?) async throws -> ConversationPage {
        pageRequests += 1
        let page = cursor.flatMap(Int.init) ?? 0
        if page < leadingPages {
            let items = (0..<50).map { item in
                ConversationSummary(
                    id: "page-\(page)-row-\(item)", title: "Other", createdAt: 0, eventCount: 1, revision: "1"
                )
            }
            return ConversationPage(items: items, nextCursor: String(page + 1))
        }
        return ConversationPage(items: [.init(
            id: "work-1", title: title, createdAt: 0, eventCount: revision, revision: String(revision)
        )], nextCursor: nil)
    }

    func history(conversationId _: String, before _: Int?) async throws -> ConversationHistoryPage {
        throw APIClientError.invalidResponse
    }

    func renameConversation(id: String, requestBody: Data) async throws -> ConversationRenameReceipt {
        requests.append(.init(id: id, body: requestBody))
        guard !outcomes.isEmpty else { throw APIClientError.invalidResponse }
        let receipt = try outcomes.removeFirst().get()
        if receipt.id == "work-1", let currentRevision = Int(receipt.revision), currentRevision > revision {
            setCurrent(title: receipt.title, revision: currentRevision)
        }
        return receipt
    }
}

private struct RenameTestDirectory {
    let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    func journal(workspaceID: String = String(repeating: "a", count: 32)) throws -> ConversationRenameJournal {
        ConversationRenameJournal(
            journal: try OperationJournal(directory: url, keyStore: RenameTestKeyStore()),
            userID: "user", organisationID: "org", workspaceID: workspaceID
        )
    }

    func remove() { try? FileManager.default.removeItem(at: url) }
}

private struct RenameTestKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data { Data(repeating: 7, count: 32) }
}

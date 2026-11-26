@testable import DSHOffice
import XCTest

private actor ConversationStub: ConversationServing, ConversationHistoryServing {
    private var workspaceChanged = false

    func changeWorkspace() {
        workspaceChanged = true
    }

    func conversations(cursor: String?) async throws -> ConversationPage {
        if cursor == nil {
            return ConversationPage(
                items: [.init(id: "one", title: "One", createdAt: 1, eventCount: 2, revision: "r1")],
                nextCursor: "page-two"
            )
        }
        return ConversationPage(
            items: [
                .init(id: "one", title: "One duplicate", createdAt: 1, eventCount: 2, revision: "r1"),
                .init(id: "two", title: "Two", createdAt: 0, eventCount: 3, revision: "r2"),
            ],
            nextCursor: nil
        )
    }

    func history(conversationId: String, before: Int?) async throws -> ConversationHistoryPage {
        if workspaceChanged {
            throw APIClientError.server(
                status: 409,
                error: NativeAPIErrorEnvelope(
                    code: "workspace_changed", message: "Your private workspace changed.",
                    requestId: "test", retryable: false
                )
            )
        }
        if before == nil {
            return ConversationHistoryPage(
                conversationId: conversationId,
                revision: "r2",
                eventCount: 3,
                items: [
                    .message(
                        sequence: 10, time: 10, role: .assistant, text: "Latest",
                        textTruncated: false, attachments: [], hasUnsupportedContent: false
                    ),
                    .result(
                        sequence: 11, time: 11, referenceId: "result-1", filename: "brochure.pdf",
                        contentType: "application/pdf", bytes: 100, digest: "sha256:test",
                        artifactVersion: 1, createdAt: 11, attribution: nil
                    ),
                ],
                nextBefore: 10,
                richParity: "partial"
            )
        }
        return ConversationHistoryPage(
            conversationId: conversationId,
            revision: "r2",
            eventCount: 3,
            items: [
                .unsupported(sequence: 1, time: nil),
                .message(
                    sequence: 10, time: 10, role: .assistant, text: "Latest",
                    textTruncated: false, attachments: [], hasUnsupportedContent: false
                ),
            ],
            nextBefore: nil,
            richParity: "partial"
        )
    }
}

final class WorkModelTests: XCTestCase {
    @MainActor
    func testBrowserHandoffEncodesTheExactOrganisationAndConversation() throws {
        let origin = try XCTUnwrap(URL(string: "https://office.example"))
        let repository = LiveConversationRepository(
            api: APIClient(baseURL: origin), tokens: WebHandoffTestTokens(),
            organisationId: "org:one", workspaceID: "private-workspace", webOrigin: origin
        )
        let conversation = ConversationSummary(
            id: "session/one?", title: "Example conversation", createdAt: 1, eventCount: 0, revision: "r1"
        )
        let model = ConversationHistoryModel(conversation: conversation, repository: repository)

        let destination = try XCTUnwrap(model.webConversationURL)
        XCTAssertEqual(destination.absoluteString, "https://office.example/account#work/conversation/b3JnOm9uZQ/c2Vzc2lvbi9vbmU_")
    }

    func testTimelineDecodesMessageResultAndOpaqueRichContent() throws {
        let data = Data(#"""
        {
          "conversationId":"one","revision":"r2","eventCount":3,"nextBefore":null,"richParity":"partial",
          "items":[
            {"kind":"message","sequence":1,"time":1000,"role":"user","text":"Hello","textTruncated":false,
             "attachments":[{
               "kind":"file","id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
               "name":"brief.pdf","mediaType":"application/pdf","bytes":42
             }],
             "hasUnsupportedContent":false},
            {"kind":"result","sequence":2,"time":2000,"referenceId":"result-1","filename":"output.pdf",
             "contentType":"application/pdf","bytes":100,"digest":"sha256:test","artifactVersion":1,
             "createdAt":2000,"attribution":{"propertyId":"property-1","instructionId":null}},
            {"kind":"message","sequence":3,"time":3000,"role":"assistant","text":"Replacement",
             "textTruncated":false,"attachments":[],"hasUnsupportedContent":false,"captureUnavailable":true},
            {"kind":"unsupported","sequence":4,"time":null,"reason":"rich-content"}
          ]
        }
        """#.utf8)

        let page = try JSONDecoder().decode(ConversationHistoryPage.self, from: data)

        XCTAssertEqual(page.items.map(\.sequence), [1, 2, 3, 4])
        XCTAssertFalse(page.items[0].captureUnavailable)
        XCTAssertTrue(page.items[2].captureUnavailable)
        if case .unsupported = page.items[3] {} else { XCTFail("Expected opaque rich-content placeholder") }
    }

    @MainActor
    func testPaginationDoesNotDuplicateConversations() async {
        let model = WorkModel(repository: ConversationStub())
        await model.load()
        await model.loadMore()

        XCTAssertEqual(model.conversations.map(\.id), ["one", "two"])
        XCTAssertNil(model.nextCursor)
    }

    @MainActor
    func testTitleSearchScansEveryConversationPageBeforeShowingMatches() async {
        let model = WorkModel(repository: ConversationStub())
        await model.load()

        model.searchText = "two"
        XCTAssertTrue(model.showsSearchProgress)
        XCTAssertTrue(model.displayedConversations.isEmpty)
        XCTAssertFalse(model.canLoadMore)
        await model.search()

        XCTAssertEqual(model.conversations.map(\.id), ["two"])
        XCTAssertEqual(model.displayedConversations.map(\.id), ["two"])
        XCTAssertNil(model.nextCursor)
        XCTAssertFalse(model.canLoadMore)
        XCTAssertFalse(model.showsEmptySearchState)

        model.searchText = "missing title"
        await model.search()
        XCTAssertTrue(model.conversations.isEmpty)
        XCTAssertTrue(model.showsEmptySearchState)
    }

    @MainActor
    func testLateTitleSearchResponseCannotReplaceTheCurrentQuery() async {
        let repository = DelayedConversationSearchStub()
        let model = WorkModel(repository: repository)
        model.searchText = "Alpha"
        let stale = Task { await model.search() }
        await repository.waitForFirstRequest()

        model.searchText = "Beta"
        await model.search()
        await repository.releaseFirstRequest()
        await stale.value

        XCTAssertEqual(model.conversations.map(\.id), ["beta"])
        XCTAssertNil(model.failure)
        XCTAssertFalse(model.isLoading)
    }

    @MainActor
    func testLateRenameRefreshCannotReplaceNewerSearchOrReopenEditor() async {
        let repository = DelayedConversationSearchStub()
        let model = WorkModel(repository: repository)
        let pending = PendingConversationRename(
            id: UUID(), conversationID: "alpha", revision: "1", title: "Plan A", requestBody: Data()
        )
        let stale = Task { await model.refreshConversationForRename(pending) }
        await repository.waitForFirstRequest()

        model.searchText = "Beta"
        await model.search()
        await repository.releaseFirstRequest()
        let staleResult = await stale.value

        XCTAssertEqual(model.conversations.map(\.id), ["beta"])
        XCTAssertEqual(model.proposedRenameTitle(for: "alpha"), "Plan A")
        XCTAssertNil(staleResult)
        XCTAssertNil(model.renameIssue)
        XCTAssertFalse(model.isLoading)
    }

    @MainActor
    func testOlderSameQueryFailureCannotReplaceANewerSuccess() async {
        let repository = OverlappingConversationSearchStub()
        let model = WorkModel(repository: repository)
        model.searchText = "plan"
        let stale = Task { await model.search() }
        await repository.waitForFirstRequest()

        await model.search()
        await repository.releaseFirstRequest()
        await stale.value

        XCTAssertEqual(model.conversations.map(\.id), ["current"])
        XCTAssertNil(model.failure)
        XCTAssertFalse(model.isLoading)
    }

    @MainActor
    func testCancelledSearchDoesNotBecomeAVisibleFailure() async {
        let repository = CancelledConversationSearchStub()
        let model = WorkModel(repository: repository)
        model.searchText = "plan"
        let request = Task { await model.search() }
        await repository.waitUntilStarted()

        request.cancel()
        await repository.release()
        await request.value

        XCTAssertNil(model.failure)
        XCTAssertTrue(model.conversations.isEmpty)
        XCTAssertFalse(model.isLoading)
    }

    @MainActor
    func testWorkspaceMismatchQuarantinesPreviouslyLoadedConversations() async {
        let repository = WorkspaceChangingConversationStub()
        let model = WorkModel(repository: repository)
        await model.load()
        XCTAssertEqual(model.conversations.map(\.id), ["old"])

        await repository.changeWorkspace()
        await model.load()

        XCTAssertTrue(model.conversations.isEmpty)
        XCTAssertNil(model.nextCursor)
        XCTAssertEqual(model.failure, "Your private workspace changed. Reopen Reagent to continue.")
        XCTAssertFalse(model.showsInitialEmptyState)
    }

    func testLiveRepositoryRejectsAConversationPageFromAReplacementWorkspace() async throws {
        let expectedWorkspace = String(repeating: "a", count: 32)
        let replacementWorkspace = String(repeating: "b", count: 32)
        let transport = WorkspaceConversationTransport(workspaceID: replacementWorkspace)
        let repository = LiveConversationRepository(
            api: APIClient(
                baseURL: try XCTUnwrap(URL(string: "https://reagent.khimba.ai")),
                transport: transport
            ),
            tokens: StaticWorkTokens(), organisationId: "org-one", workspaceID: expectedWorkspace
        )

        do {
            _ = try await repository.conversations(cursor: "page-two")
            XCTFail("Expected the replacement workspace page to be rejected")
        } catch {
            XCTAssertEqual(error as? ConversationRepositoryError, .workspaceChanged)
        }
        let request = await transport.request
        XCTAssertEqual(request?.url?.path, "/api/mobile/v1/workspace")
        let components = try XCTUnwrap(request?.url.flatMap {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)
        })
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "limit" })?.value, "50")
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "cursor" })?.value, "page-two")
    }

    @MainActor
    func testHistoryPrependsEarlierItemsInSequenceOrderWithoutDuplicates() async {
        let repository = ConversationStub()
        let conversation = ConversationSummary(id: "one", title: "One", createdAt: 1, eventCount: 3, revision: "r2")
        let model = ConversationHistoryModel(conversation: conversation, repository: repository)

        await model.load()
        await model.load(reset: false)

        XCTAssertEqual(model.items.map(\.sequence), [1, 10, 11])
        XCTAssertEqual(model.transcriptItems.map(\.sequence), [10, 11])
        XCTAssertFalse(model.hasUnavailableTranscriptTail)
        XCTAssertNil(model.nextBefore)
    }

    @MainActor
    func testWorkspaceChangeClearsPreviouslyLoadedHistory() async {
        let repository = ConversationStub()
        let conversation = ConversationSummary(id: "one", title: "One", createdAt: 1, eventCount: 3, revision: "r2")
        let model = ConversationHistoryModel(conversation: conversation, repository: repository)
        await model.load()
        XCTAssertFalse(model.items.isEmpty)

        await repository.changeWorkspace()
        await model.load()

        XCTAssertTrue(model.isAccessUnavailable)
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertNil(model.nextBefore)
    }

    @MainActor
    func testChangingConversationClearsScopedHistory() async {
        let repository = ConversationStub()
        let first = ConversationSummary(id: "one", title: "One", createdAt: 1, eventCount: 3, revision: "r2")
        let second = ConversationSummary(id: "two", title: "Two", createdAt: 2, eventCount: 0, revision: "r1")
        let model = ConversationHistoryModel(conversation: first, repository: repository)
        await model.load()

        model.reset(to: second)

        XCTAssertEqual(model.conversation.id, "two")
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertFalse(model.hasLoaded)
    }
}

private actor DelayedConversationSearchStub: ConversationServing, ConversationHistoryServing {
    private var requests = 0
    private var firstStarted = false
    private var firstStartedWaiter: CheckedContinuation<Void, Never>?
    private var firstRequest: CheckedContinuation<Void, Never>?

    func waitForFirstRequest() async {
        if firstStarted { return }
        await withCheckedContinuation { firstStartedWaiter = $0 }
    }

    func releaseFirstRequest() {
        firstRequest?.resume()
        firstRequest = nil
    }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        requests += 1
        if requests == 1 {
            firstStarted = true
            firstStartedWaiter?.resume()
            firstStartedWaiter = nil
            await withCheckedContinuation { firstRequest = $0 }
        }
        return ConversationPage(items: [
            .init(id: "alpha", title: "Alpha plan", createdAt: 2, eventCount: 1, revision: "1"),
            .init(id: "beta", title: "Beta plan", createdAt: 1, eventCount: 1, revision: "1"),
        ], nextCursor: nil)
    }

    func history(conversationId: String, before _: Int?) async throws -> ConversationHistoryPage {
        ConversationHistoryPage(
            conversationId: conversationId, revision: "1", eventCount: 0,
            items: [], nextBefore: nil, richParity: "partial"
        )
    }
}

private actor OverlappingConversationSearchStub: ConversationServing, ConversationHistoryServing {
    private var requests = 0
    private var firstStarted = false
    private var firstStartedWaiter: CheckedContinuation<Void, Never>?
    private var firstRequest: CheckedContinuation<Void, Never>?

    func waitForFirstRequest() async {
        if firstStarted { return }
        await withCheckedContinuation { firstStartedWaiter = $0 }
    }

    func releaseFirstRequest() {
        firstRequest?.resume()
        firstRequest = nil
    }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        requests += 1
        if requests == 1 {
            firstStarted = true
            firstStartedWaiter?.resume()
            firstStartedWaiter = nil
            await withCheckedContinuation { firstRequest = $0 }
            throw APIClientError.http(status: 503)
        }
        return ConversationPage(items: [
            .init(id: "current", title: "Current plan", createdAt: 1, eventCount: 1, revision: "1"),
        ], nextCursor: nil)
    }

    func history(conversationId: String, before _: Int?) async throws -> ConversationHistoryPage {
        ConversationHistoryPage(
            conversationId: conversationId, revision: "1", eventCount: 0,
            items: [], nextBefore: nil, richParity: "partial"
        )
    }
}

private actor CancelledConversationSearchStub: ConversationServing, ConversationHistoryServing {
    private var started = false
    private var startedWaiter: CheckedContinuation<Void, Never>?
    private var request: CheckedContinuation<Void, Never>?

    func waitUntilStarted() async {
        if started { return }
        await withCheckedContinuation { startedWaiter = $0 }
    }

    func release() {
        request?.resume()
        request = nil
    }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        started = true
        startedWaiter?.resume()
        startedWaiter = nil
        await withCheckedContinuation { request = $0 }
        return ConversationPage(items: [
            .init(id: "cancelled", title: "Cancelled", createdAt: 1, eventCount: 1, revision: "1"),
        ], nextCursor: nil)
    }

    func history(conversationId: String, before _: Int?) async throws -> ConversationHistoryPage {
        ConversationHistoryPage(
            conversationId: conversationId, revision: "1", eventCount: 0,
            items: [], nextBefore: nil, richParity: "partial"
        )
    }
}

private actor WorkspaceChangingConversationStub: ConversationServing, ConversationHistoryServing {
    private var changed = false

    func changeWorkspace() { changed = true }

    func conversations(cursor _: String?) async throws -> ConversationPage {
        if changed { throw ConversationRepositoryError.workspaceChanged }
        return ConversationPage(items: [
            .init(id: "old", title: "Old workspace", createdAt: 1, eventCount: 1, revision: "1"),
        ], nextCursor: "next")
    }

    func history(conversationId: String, before _: Int?) async throws -> ConversationHistoryPage {
        ConversationHistoryPage(
            conversationId: conversationId, revision: "1", eventCount: 0,
            items: [], nextBefore: nil, richParity: "partial"
        )
    }
}

private actor WorkspaceConversationTransport: HTTPTransport {
    private(set) var request: URLRequest?
    private let workspaceID: String

    init(workspaceID: String) { self.workspaceID = workspaceID }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        self.request = request
        let body = Data(#"""
        {
          "workspace":{"id":"\#(workspaceID)","readiness":"ready"},
          "conversations":{"items":[],"nextCursor":null}
        }
        """#.utf8)
        let response = try XCTUnwrap(HTTPURLResponse(
            url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Type": "application/json", "X-Office-Organisation": "org-one"]
        ))
        return (body, response)
    }
}

private struct StaticWorkTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access-token" }
}

private struct WebHandoffTestTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { throw AuthenticationError.signedOut }
}

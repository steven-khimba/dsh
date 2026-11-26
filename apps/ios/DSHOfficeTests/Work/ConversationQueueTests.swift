import XCTest
@testable import DSHOffice

@MainActor
final class ConversationQueueTests: XCTestCase {
    func testLiveRepositoryUsesOwnerFixedPageAndOnlySendsOpaqueCursor() async throws {
        let transport = QueueWireTransport()
        let api = APIClient(baseURL: try XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let repository = LiveConversationRepository(
            api: api, tokens: QueueTokenProvider(), organisationId: "org-a", workspaceID: "workspace-a"
        )
        _ = try await repository.queue(conversationID: "conversation / one", cursor: nil)
        let cursor = "10." + String(repeating: "a", count: 64)
        _ = try await repository.queue(conversationID: "conversation / one", cursor: cursor)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(
            requests[0].url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.percentEncodedPath },
            "/api/mobile/v1/workspace/conversations/conversation%20%2F%20one/queue"
        )
        let firstQuery = requests[0].url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems
        let nextQuery = requests[1].url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems
        XCTAssertEqual(firstQuery, [URLQueryItem(name: "expectedWorkspaceId", value: "workspace-a")])
        XCTAssertEqual(nextQuery, [
            URLQueryItem(name: "expectedWorkspaceId", value: "workspace-a"),
            URLQueryItem(name: "cursor", value: cursor),
        ])
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-Office-Organisation"), "org-a")
    }

    func testLoadsTenItemPagesWithoutDuplicates() async {
        let repository = QueueFixture()
        let model = ConversationQueueModel(conversationID: "conversation-1", repository: repository)
        await model.load()
        XCTAssertEqual(model.items.map(\.id), ["one"])
        XCTAssertEqual(model.nextCursor, "page-two")
        await model.load(reset: false)
        XCTAssertEqual(model.items.map(\.id), ["one", "two"])
        XCTAssertNil(model.nextCursor)
        let cursors = await repository.cursors
        XCTAssertEqual(cursors, [nil, "page-two"])
    }

    func testQueueChangedRefreshesWithoutReplayingMutation() async {
        let repository = QueueFixture(mutationError: .server(status: 409, error: queueEnvelope(
            code: "queue_changed", message: "Queue changed."
        )))
        let model = ConversationQueueModel(conversationID: "conversation-1", repository: repository)
        await model.load()
        await model.remove(model.items[0])
        let mutations = await repository.mutations
        let cursors = await repository.cursors
        XCTAssertEqual(mutations.count, 1)
        XCTAssertEqual(cursors, [nil, nil])
        XCTAssertEqual(model.actionNotice, "The pending queue changed. It has been refreshed.")
    }

    func testForbiddenEditStaysAnActionErrorWithoutLosingScope() async {
        let repository = QueueFixture(mutationError: .server(status: 403, error: queueEnvelope(
            code: "ai_consent_required", message: "Review AI privacy information before editing."
        )))
        let model = ConversationQueueModel(conversationID: "conversation-1", repository: repository)
        await model.load()
        let retained = await model.edit(model.items[0], text: "Revised text")
        XCTAssertFalse(model.isAccessUnavailable)
        XCTAssertEqual(model.actionNotice, "Review AI privacy information before editing.")
        XCTAssertEqual(retained, "Review AI privacy information before editing.")
        let cursors = await repository.cursors
        XCTAssertEqual(cursors, [nil])
    }

    func testFailedPostActionReloadClearsStaleRowsAndDisablesMutations() async {
        let repository = QueueFixture(refreshError: .server(status: 503, error: queueEnvelope(
            code: "unavailable", message: "Queue refresh failed."
        )))
        let model = ConversationQueueModel(conversationID: "conversation-1", repository: repository)
        await model.load()
        await model.remove(model.items[0])
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertNil(model.nextCursor)
        XCTAssertFalse(model.hasLoaded)
        XCTAssertNil(model.mutatingItemID)
        XCTAssertEqual(model.failure, "Queue refresh failed.")
        XCTAssertEqual(
            model.actionNotice,
            "The pending queue could not be refreshed. Refresh it before making another change."
        )
    }

    func testCloseDiscardsLatePageState() async {
        let repository = QueueFixture(delay: 50_000_000)
        let model = ConversationQueueModel(conversationID: "conversation-1", repository: repository)
        let load = Task { await model.load() }
        await Task.yield()
        model.close()
        await load.value
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertFalse(model.hasLoaded)
        XCTAssertFalse(model.isLoading)
    }

    func testWorkspaceChangeMakesQueueUnavailable() async {
        let repository = QueueFixture(mutationError: .server(status: 409, error: queueEnvelope(
            code: "workspace_changed", message: "The workspace changed."
        )))
        let model = ConversationQueueModel(conversationID: "conversation-1", repository: repository)
        await model.load()
        await model.steer(model.items[0])
        XCTAssertTrue(model.isAccessUnavailable)
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertEqual(model.failure, "The workspace changed.")
    }
}

private struct QueueTokenProvider: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access-token" }
}

private actor QueueWireTransport: HTTPTransport {
    private(set) var requests: [URLRequest] = []

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let body = Data(#"{"items":[],"nextCursor":null,"available":true}"#.utf8)
        guard let url = request.url, let response = HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json", "X-Office-Organisation": "org-a"]
        ) else { throw APIClientError.invalidResponse }
        return (body, response)
    }
}

private actor QueueFixture: ConversationQueueServing {
    let mutationError: APIClientError?
    let refreshError: APIClientError?
    let delay: UInt64
    var cursors: [String?] = []
    var mutations: [ConversationQueueMutation] = []

    init(mutationError: APIClientError? = nil, refreshError: APIClientError? = nil, delay: UInt64 = 0) {
        self.mutationError = mutationError
        self.refreshError = refreshError
        self.delay = delay
    }

    func queue(conversationID _: String, cursor: String?) async throws -> ConversationQueuePage {
        cursors.append(cursor)
        if delay > 0 { try await Task.sleep(nanoseconds: delay) }
        if cursors.count > 1, let refreshError { throw refreshError }
        return ConversationQueuePage(items: [queueItem(id: cursor == nil ? "one" : "two")],
            nextCursor: cursor == nil ? "page-two" : nil, available: true)
    }

    func mutateQueue(conversationID _: String, mutation: ConversationQueueMutation) async throws {
        mutations.append(mutation)
        if let mutationError { throw mutationError }
    }
}

private func queueItem(id: String) -> ConversationQueueItem {
    ConversationQueueItem(id: id, revision: "revision-\(id)", text: "Please check the brochure.",
        placement: .queued, canEdit: true, canSteer: true, hasAttachments: false)
}

private func queueEnvelope(code: String, message: String) -> NativeAPIErrorEnvelope {
    NativeAPIErrorEnvelope(code: code, message: message, requestId: "request", retryable: false)
}

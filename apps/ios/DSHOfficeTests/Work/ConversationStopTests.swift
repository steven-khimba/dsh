@testable import DSHOffice
import Foundation
import Testing

struct ConversationStopTests {
    @MainActor
    @Test func acknowledgesOnlyTheExplicitTurnAndNeverStopsItsSuccessorAutomatically() async throws {
        let fixture = StopFollowFixture(outcomes: [.success(()), .success(())])
        let model = makeHistory(fixture)
        let follow = Task { await model.followWhileActive() }
        defer { follow.cancel() }
        await fixture.waitForOpen()
        try await fixture.deliver(snapshot(turn: 4))
        let first = try #require(model.stoppableTurn)
        await model.stopResponse(first)
        #expect(model.stoppableTurn == nil)
        #expect(await fixture.requests == [first])
        await model.stopResponse(first)
        #expect(await fixture.requests == [first])

        try await fixture.deliver(frame("""
            {"type":"durable","epoch":"one","revision":2,"cursor":6,"operation":"append","items":[],
             "activeTurn":{"sequence":6,"startedAt":2000}}
            """))
        let current = try #require(model.stoppableTurn)
        #expect(current.sequence == 6)
        await model.stopResponse(first)
        #expect(await fixture.requests == [first])
        await model.stopResponse(current)
        #expect(await fixture.requests == [first, current])
    }

    @MainActor
    @Test(arguments: [409, 503])
    func staleOrUnconfirmedStopRequiresNewSnapshotAndAnotherExplicitTap(status: Int) async throws {
        let fixture = StopFollowFixture(outcomes: [
            .failure(.server(status: status, error: .init(
                code: status == 409 ? "turn_changed" : "stop_unconfirmed",
                message: "Unconfirmed", requestId: "stop", retryable: status == 503
            ))),
            .success(()),
        ])
        let model = makeHistory(fixture)
        let follow = Task { await model.followWhileActive() }
        defer { follow.cancel() }
        await fixture.waitForOpen()
        try await fixture.deliver(snapshot(turn: 4))
        let first = try #require(model.stoppableTurn)
        let previous = model.followRefreshID

        await model.stopResponse(first)
        #expect(model.stoppableTurn == nil)
        #expect(model.followRefreshID != previous)
        await model.stopResponse(first)
        #expect(await fixture.requests == [first])
        follow.cancel()
        await follow.value

        let restarted = Task { await model.followWhileActive() }
        defer { restarted.cancel() }
        await fixture.waitForOpen()
        if status == 409 {
            try await fixture.deliver(snapshot(turn: 4))
            #expect(model.stoppableTurn == nil)
            try await fixture.deliver(frame("""
                {"type":"durable","epoch":"one","revision":2,"cursor":6,"operation":"append","items":[],
                 "activeTurn":{"sequence":6,"startedAt":2000}}
                """))
        } else {
            try await fixture.deliver(snapshot(turn: 6))
        }
        let second = try #require(model.stoppableTurn)
        #expect(await fixture.requests == [first])
        await model.stopResponse(second)
        #expect(await fixture.requests == [first, second])
    }

    @MainActor
    @Test(arguments: [401, 403, 404])
    func stopAccessLossImmediatelyRemovesPrivateHistory(status: Int) async throws {
        let fixture = StopFollowFixture(outcomes: [.failure(.server(status: status, error: .init(
            code: "unavailable", message: "Unavailable", requestId: "stop", retryable: false
        )))])
        let model = makeHistory(fixture)
        await model.load()
        #expect(!model.items.isEmpty)
        let follow = Task { await model.followWhileActive() }
        defer { follow.cancel() }
        await fixture.waitForOpen()
        try await fixture.deliver(snapshot(turn: 4))
        await model.stopResponse(try #require(model.stoppableTurn))

        #expect(model.isAccessUnavailable)
        #expect(model.items.isEmpty)
        #expect(model.displayedItems.isEmpty)
        #expect(model.stoppableTurn == nil)
        #expect(await fixture.requests.count == 1)
    }

    @MainActor
    @Test func reconnectKeepsLastReportedActivityAndDisablesStaleStop() async throws {
        let fixture = StopFollowFixture(outcomes: [])
        let model = makeHistory(fixture)
        let follow = Task { await model.followWhileActive() }
        defer { follow.cancel() }
        await fixture.waitForOpen()
        try await fixture.deliver(snapshot(turn: 4))
        try await fixture.deliver(frame("""
            {"type":"durable","epoch":"one","revision":2,"cursor":5,"operation":"append","items":[
              {"kind":"activity","sequence":5,"activity":{
                "id":"search","kind":"webSearch","state":"running","title":"Searching the web"}}
            ]}
            """))
        #expect(model.transcriptItems.count == 1)
        #expect(model.stoppableTurn?.sequence == 4)

        await fixture.disconnect()
        await fixture.waitForOpen()
        #expect(model.isReconnecting)
        #expect(model.transcriptItems.count == 1)
        #expect(model.stoppableTurn == nil)
        try await fixture.deliver(frame("""
            {"type":"snapshot","epoch":"two","revision":1,"conversationId":"work","cursor":6,"hasMore":false,
             "activeTurn":null,"items":[
              {"kind":"activity","sequence":5,"activity":{
                "id":"search","kind":"webSearch","state":"running","title":"Searching the web"}},
              {"kind":"activity","sequence":6,"activity":{
                "id":"search","kind":"webSearch","state":"completed","title":"Searched the web"}}
            ]}
            """))
        #expect(!model.isReconnecting)
        #expect(model.transcriptItems.count == 1)
        guard case let .activity(activity) = model.transcriptItems.first else {
            Issue.record("Expected the activity to remain visible after reconnecting.")
            return
        }
        #expect(activity.state == .completed)
        #expect(activity.sequence == 5)
    }

    @MainActor
    @Test func keepsDurableActivityWhenTheForegroundStreamStops() async throws {
        let fixture = StopFollowFixture(outcomes: [])
        let model = makeHistory(fixture)
        await model.load()
        let follow = Task { await model.followWhileActive() }
        defer { follow.cancel() }
        await fixture.waitForOpen()
        try await fixture.deliver(frame("""
            {"type":"snapshot","epoch":"one","revision":1,"conversationId":"work","cursor":2,
             "hasMore":true,"nextBefore":1,"items":[{"kind":"activity","sequence":2,
              "activity":{"id":"search","kind":"webSearch","state":"completed","title":"Web search"}}]}
            """))
        try await fixture.deliver(frame("""
            {"type":"assistant","epoch":"one","revision":2,"phase":"start","attemptId":"draft","startedAfterSequence":2}
            """))
        follow.cancel()
        await follow.value

        #expect(model.followState == nil)
        #expect(model.displayedBefore == 1)
        #expect(model.transcriptItems.map(\.id) == ["activity:2:search"])
        #expect(model.stoppableTurn == nil)
    }

    @MainActor
    @Test func researchProgressAloneDoesNotHideAnUnavailableAnswer() async throws {
        let fixture = StopFollowFixture(outcomes: [])
        let model = makeHistory(fixture)
        let follow = Task { await model.followWhileActive() }
        defer { follow.cancel() }
        await fixture.waitForOpen()
        try await fixture.deliver(frame("""
            {"type":"snapshot","epoch":"one","revision":1,"conversationId":"work","cursor":3,"hasMore":false,
             "items":[
              {"kind":"message","sequence":0,"role":"user","text":"Research a valuation","textTruncated":false,
               "attachments":[],"hasUnsupportedContent":false},
              {"kind":"activity","sequence":2,"activity":{
                "id":"activity:hosted:2:web_fetch","kind":"webSearch","state":"completed","title":"Web page fetch"}},
              {"kind":"message","sequence":2,"role":"assistant","text":"_Web page fetch requested…_",
               "textTruncated":false,"attachments":[],"hasUnsupportedContent":true},
              {"kind":"unsupported","sequence":3}
             ]}
            """))
        #expect(model.hasUnavailableTranscriptTail)
    }

    @Test func stopPostsTheExactWorkspaceAndTurnAndRejectsAnUnacknowledgedReceipt() async throws {
        let origin = try #require(URL(string: "https://office.example"))
        let tokens = StopTestTokens()
        let accepted = StopHTTPFixture(accepted: true)
        let rejected = StopHTTPFixture(accepted: false)
        let workspace = String(repeating: "a", count: 32)
        let repository = LiveConversationRepository(
            api: APIClient(baseURL: origin, transport: accepted), tokens: tokens,
            organisationId: "org", workspaceID: workspace
        )
        let turn = ConversationActiveTurn(sequence: 7, startedAt: 1_795_521_600_000)
        try await repository.stop(conversationId: "work/one", activeTurn: turn)
        let request = try #require(await accepted.requests.first)
        let url = try #require(request.url)
        let parts = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(parts.percentEncodedPath == "/api/mobile/v1/workspace/conversations/work%2Fone/stop")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "X-Office-Organisation") == "org")
        let data = try #require(request.httpBody)
        let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(body["expectedWorkspaceId"] as? String == workspace)
        #expect(body["turnSequence"] as? Int == turn.sequence)
        #expect(body["turnStartedAt"] as? Double == turn.startedAt)

        let bad = LiveConversationRepository(
            api: APIClient(baseURL: origin, transport: rejected), tokens: tokens,
            organisationId: "org", workspaceID: workspace
        )
        await #expect(throws: APIClientError.invalidResponseBody) {
            try await bad.stop(conversationId: "work/one", activeTurn: turn)
        }
    }

    @MainActor
    @Test func initialLegacyControlsRejectionFallsBackToLiveReadOnlyUpdates() async throws {
        let repository = try streamRepository("legacy.example")
        var delivered: [ConversationStreamFrame] = []
        try await repository.follow(conversationId: "work") { delivered.append($0) }
        #expect(delivered.count == 1)
        #expect(delivered.first?.activeTurnUpdate == .unchanged)
    }

    @MainActor
    @Test func legacyModeRejectsUnexpectedStopControls() async throws {
        let repository = try streamRepository("legacy-controls.example")
        await #expect(throws: ConversationStreamError.invalidFrame) {
            try await repository.follow(conversationId: "work") { _ in
                Issue.record("Legacy mode must not deliver an active Stop token")
            }
        }
    }

    @MainActor
    @Test func authenticationAndTrustErrorsNeverFallBackToLegacyStreaming() async throws {
        let forbidden = try streamRepository("signed-out.example")
        await #expect(throws: APIClientError.http(status: 401)) {
            try await forbidden.follow(conversationId: "work") { _ in }
        }
        let foreign = try streamRepository("foreign.example")
        await #expect(throws: APIClientError.organisationMismatch(expected: "org", received: "foreign")) {
            try await foreign.follow(conversationId: "work") { _ in }
        }
        let invalid = try streamRepository("other-error.example")
        await #expect(throws: APIClientError.server(status: 400, error: .init(
            code: "other_error", message: "Rejected", requestId: "stream", retryable: false
        ))) { try await invalid.follow(conversationId: "work") { _ in } }
    }

    private func streamRepository(_ host: String) throws -> LiveConversationRepository {
        let origin = try #require(URL(string: "https://\(host)"))
        let transport = URLSessionHTTPTransport(protocolClasses: [StopStreamProtocol.self])
        return LiveConversationRepository(
            api: APIClient(baseURL: origin, streamTransport: transport), tokens: StopTestTokens(),
            organisationId: "org", workspaceID: String(repeating: "a", count: 32)
        )
    }

    @MainActor
    private func makeHistory(_ fixture: StopFollowFixture) -> ConversationHistoryModel {
        ConversationHistoryModel(
            conversation: ConversationSummary(id: "work", title: "Work", createdAt: 0, eventCount: 0, revision: "0"),
            repository: fixture
        )
    }

    private func snapshot(turn: Int) throws -> ConversationStreamFrame {
        try frame("""
            {"type":"snapshot","epoch":"one","revision":1,"conversationId":"work","cursor":\(turn),
             "hasMore":false,"items":[],"activeTurn":{"sequence":\(turn),"startedAt":1000}}
            """)
    }

    private func frame(_ json: String) throws -> ConversationStreamFrame {
        try JSONDecoder().decode(ConversationStreamFrame.self, from: Data(json.utf8))
    }
}

private actor StopFollowFixture: ConversationHistoryServing, ConversationFollowing, ConversationStopping {
    private struct Delivery: Sendable {
        let frame: ConversationStreamFrame
        let completed: CheckedContinuation<Void, any Error>
    }

    private var delivery: AsyncStream<Delivery>.Continuation?
    private var opened: CheckedContinuation<Void, Never>?
    private var outcomes: [Result<Void, APIClientError>]
    private(set) var requests: [ConversationActiveTurn] = []

    init(outcomes: [Result<Void, APIClientError>]) { self.outcomes = outcomes }

    func waitForOpen() async {
        if delivery == nil { await withCheckedContinuation { opened = $0 } }
    }

    func disconnect() {
        delivery?.finish()
        delivery = nil
    }

    func deliver(_ frame: ConversationStreamFrame) async throws {
        let delivery = try #require(delivery)
        try await withCheckedThrowingContinuation { (completed: CheckedContinuation<Void, any Error>) in
            if case .terminated = delivery.yield(Delivery(frame: frame, completed: completed)) {
                completed.resume(throwing: CancellationError())
            }
        }
    }

    func follow(
        conversationId _: String, receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws {
        let stream = AsyncStream<Delivery>.makeStream()
        delivery = stream.continuation
        opened?.resume()
        opened = nil
        defer { delivery = nil }
        for await item in stream.stream {
            do {
                try await receive(item.frame)
                item.completed.resume()
            } catch {
                item.completed.resume(throwing: error)
                throw error
            }
        }
    }

    func history(conversationId: String, before _: Int?) async throws -> ConversationHistoryPage {
        ConversationHistoryPage(
            conversationId: conversationId, revision: "1", eventCount: 1,
            items: [.unsupported(sequence: 0, time: nil)], nextBefore: nil, richParity: "partial"
        )
    }

    func stop(conversationId _: String, activeTurn: ConversationActiveTurn) async throws {
        requests.append(activeTurn)
        guard !outcomes.isEmpty else { throw APIClientError.invalidResponse }
        try outcomes.removeFirst().get()
    }
}

private struct StopTestTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "test-token" }
}

private actor StopHTTPFixture: HTTPTransport {
    let accepted: Bool
    private(set) var requests: [URLRequest] = []

    init(accepted: Bool) { self.accepted = accepted }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let url = try #require(request.url)
        let response = try #require(HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: nil, headerFields: ["X-Office-Organisation": "org"]
        ))
        return (Data("{\"accepted\":\(accepted)}".utf8), response)
    }
}

private final class StopStreamProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host?.hasSuffix(".example") == true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host else {
            client?.urlProtocol(self, didFailWithError: APIClientError.invalidResponse)
            return
        }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let controls = query.contains(URLQueryItem(name: "controls", value: "1"))
        let status = controls ? (host == "signed-out.example" ? 401 : 400) : 200
        let type = controls ? "application/json" : "text/event-stream"
        let org = controls && host == "foreign.example" ? "foreign" : "org"
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: [
            "Content-Type": type, "X-Office-Organisation": org,
        ]) else {
            client?.urlProtocol(self, didFailWithError: APIClientError.invalidResponse)
            return
        }
        let data: Data
        if controls {
            let code = host == "other-error.example" ? "other_error" : "invalid_request"
            data = Data("""
                {"code":"\(code)","message":"Rejected","requestId":"stream","retryable":false}
                """.utf8)
        } else {
            let turn = host == "legacy-controls.example" ? ",\"activeTurn\":{\"sequence\":4,\"startedAt\":1000}" : ""
            let frame = """
                {"type":"snapshot","epoch":"one","revision":1,"conversationId":"work","cursor":4,\
                "hasMore":false,"items":[]\(turn)}
                """
            data = Data("event: snapshot\ndata: \(frame)\n\n".utf8)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

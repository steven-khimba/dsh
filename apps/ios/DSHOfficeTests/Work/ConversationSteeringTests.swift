@testable import DSHOffice
import Foundation
import Testing

struct ConversationSteeringTests {
    @Test func exactSteeringSurvivesRestartAndCannotBeRetriedAsQueue() async throws {
        let storage = SteeringStorage()
        defer { storage.remove() }
        let transport = SteeringTransport(rejections: [1: .timedOut])
        let first = try storage.repository(transport: transport)
        await #expect(throws: ConversationComposeError.uncertain) {
            try await first.steer(conversationID: "work", text: " Follow this path. ")
        }

        let restarted = try storage.repository(transport: transport)
        let pending = try #require(await restarted.pendingMessage(conversationID: "work"))
        #expect(pending.mode == .steer)
        #expect(pending.text == "Follow this path.")
        let wrongMode = PendingConversationMessage(
            requestID: pending.requestID, text: pending.text, retryable: true, mode: .queue
        )
        await #expect(throws: OperationJournalError.requestIdentityConflict) {
            try await restarted.retry(conversationID: "work", pending: wrongMode)
        }
        #expect(await transport.requests.count == 1)

        try await restarted.retry(conversationID: "work", pending: pending)
        let requests = await transport.requests
        #expect(requests.count == 2)
        #expect(requests.first?.httpBody == requests.last?.httpBody)
        let data = try #require(requests.last?.httpBody)
        let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
        #expect(body["mode"] == "steer")
        #expect(body["expectedWorkspaceId"] == storage.workspaceID)
        #expect(body["requestId"] == pending.requestID.uuidString.lowercased())
        #expect(try await restarted.pendingMessage(conversationID: "work") == nil)
    }

    @Test func legacyQueuePayloadDecodesAndReplaysTheOriginalBytes() async throws {
        let storage = SteeringStorage()
        defer { storage.remove() }
        let oldID = UUID()
        let oldPayload = Data("""
            {"mode":"queue","requestId":"\(oldID.uuidString.lowercased())","text":"Existing draft","timeZone":"UTC"}
            """.utf8)
        let journal = try storage.journal()
        try await journal.begin(
            scope: OperationScope(
                userID: "user", organisationID: "org", workspaceID: storage.workspaceID,
                owner: "conversation-message", resourceID: "work"
            ),
            requestID: oldID, payload: oldPayload, baseRevision: nil,
            retryDeadline: storage.now.addingTimeInterval(60)
        )

        let transport = SteeringTransport()
        let repository = try storage.repository(transport: transport)
        let pending = try #require(await repository.pendingMessage(conversationID: "work"))
        #expect(pending.mode == .queue)
        try await repository.retry(conversationID: "work", pending: pending)
        #expect(await transport.requests.first?.httpBody == oldPayload)
        #expect(try await repository.pendingMessage(conversationID: "work") == nil)
    }

    @Test func workspaceChangeLeavesTheAmbiguousRequestPending() async throws {
        let storage = SteeringStorage()
        defer { storage.remove() }
        let transport = SteeringTransport(rejections: [
            1: .timedOut,
            2: .server(status: 409, code: "workspace_changed", message: "Workspace changed", id: "scope"),
        ])
        let repository = try storage.repository(transport: transport)
        await #expect(throws: ConversationComposeError.uncertain) {
            try await repository.steer(conversationID: "work", text: "Keep this steering request.")
        }
        let pending = try #require(await repository.pendingMessage(conversationID: "work"))

        await #expect(throws: APIClientError.server(status: 409, error: .init(
            code: "workspace_changed", message: "Workspace changed", requestId: "scope", retryable: false
        ))) { try await repository.retry(conversationID: "work", pending: pending) }

        #expect(try await repository.pendingMessage(conversationID: "work") == pending)
        let requests = await transport.requests
        #expect(requests.count == 2)
        #expect(requests.first?.httpBody == requests.last?.httpBody)
    }

    @Test func signInFailureOnRetryKeepsTheOriginalSteeringRequestUntilAcknowledged() async throws {
        let storage = SteeringStorage()
        defer { storage.remove() }
        let transport = SteeringTransport(rejections: [
            1: .server(status: 503, code: "prompt_unconfirmed", message: "Message unconfirmed", id: "send"),
            2: .server(status: 401, code: "unauthenticated", message: "Sign in to continue", id: "auth"),
        ])
        let repository = try storage.repository(transport: transport)
        await #expect(throws: ConversationComposeError.uncertain) {
            try await repository.steer(conversationID: "work", text: "Steer the active response.")
        }
        let original = try #require(await repository.pendingMessage(conversationID: "work"))
        await #expect(throws: APIClientError.server(status: 401, error: .init(
            code: "unauthenticated", message: "Sign in to continue", requestId: "auth", retryable: false
        ))) { try await repository.retry(conversationID: "work", pending: original) }

        let restarted = try storage.repository(transport: transport)
        let pending = try #require(await restarted.pendingMessage(conversationID: "work"))
        #expect(pending.requestID == original.requestID)
        #expect(pending.mode == .steer)
        try await restarted.retry(conversationID: "work", pending: pending)
        #expect(try await restarted.pendingMessage(conversationID: "work") == nil)
        let requests = await transport.requests
        #expect(requests.count == 3)
        #expect(requests.allSatisfy { $0.httpBody == requests.first?.httpBody })
    }

    @Test func definitiveFirstSendRejectionStillSettlesTheNewRequest() async throws {
        let storage = SteeringStorage()
        defer { storage.remove() }
        let transport = SteeringTransport(rejections: [
            1: .server(status: 401, code: "unauthenticated", message: "Sign in to continue", id: "auth"),
        ])
        let repository = try storage.repository(transport: transport)
        await #expect(throws: APIClientError.server(status: 401, error: .init(
            code: "unauthenticated", message: "Sign in to continue", requestId: "auth", retryable: false
        ))) { try await repository.send(conversationID: "work", text: "New message") }
        #expect(try await repository.pendingMessage(conversationID: "work") == nil)
        #expect(await transport.requests.count == 1)
    }

    @MainActor
    @Test func composerRequiresConsentAndKeepsOrdinarySendInQueueMode() async {
        let service = SteeringComposeFixture()
        let model = ConversationComposeModel(conversationID: "work", service: service)
        await model.load()
        model.draft = "Guide the current response."
        #expect(model.supportsSteering)
        #expect(!(await model.send(mode: .steer)))
        #expect(await service.modes.isEmpty)

        await model.acceptDisclosure()
        #expect(await model.send(mode: .steer))
        #expect(model.draft.isEmpty)
        model.draft = "Send this normally."
        #expect(await model.send())
        #expect(await service.modes == [.steer, .queue])
    }
}

private struct SteeringStorage {
    let now = Date(timeIntervalSince1970: 20_000)
    let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    let workspaceID = String(repeating: "a", count: 32)

    func journal() throws -> OperationJournal {
        try OperationJournal(
            directory: root.appending(path: "operations", directoryHint: .isDirectory),
            keyStore: SteeringKeyStore(), now: { now }
        )
    }

    func repository(transport: SteeringTransport) throws -> LiveConversationComposeRepository {
        let origin = try #require(URL(string: "https://office.example"))
        return try LiveConversationComposeRepository(
            api: APIClient(baseURL: origin, transport: transport), tokens: SteeringTokens(),
            userID: "user", organisationID: "org", workspaceID: workspaceID, operationJournal: journal(),
            draftStore: PrivateDraftStore(
                directory: root.appending(path: "drafts", directoryHint: .isDirectory),
                keyStore: SteeringKeyStore(), now: { now }
            ),
            now: { now }
        )
    }

    func remove() { try? FileManager.default.removeItem(at: root) }
}

private struct SteeringTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "test-token" }
}

private struct SteeringKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data { Data(repeating: 19, count: 32) }
}

private actor SteeringTransport: HTTPTransport {
    enum Rejection: Sendable {
        case timedOut
        case server(status: Int, code: String, message: String, id: String)
    }

    let rejections: [Int: Rejection]
    private(set) var requests: [URLRequest] = []

    init(rejections: [Int: Rejection] = [:]) { self.rejections = rejections }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let url = try #require(request.url)
        if let rejection = rejections[requests.count] {
            switch rejection {
            case .timedOut:
                throw URLError(.timedOut)
            case let .server(status, code, message, id):
                let response = try #require(HTTPURLResponse(
                    url: url, statusCode: status, httpVersion: nil, headerFields: ["X-Office-Organisation": "org"]
                ))
                let json = try JSONSerialization.data(withJSONObject: [
                    "code": code, "message": message, "requestId": id, "retryable": status >= 500,
                ])
                return (json, response)
            }
        }
        let data = try #require(request.httpBody)
        let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
        let id = try #require(body["requestId"])
        let response = try #require(HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: nil, headerFields: ["X-Office-Organisation": "org"]
        ))
        return (Data("{\"requestId\":\"\(id)\",\"accepted\":true}".utf8), response)
    }
}

private actor SteeringComposeFixture: ConversationComposeServing, ConversationSteering {
    let disclosure = AIDisclosure(version: "v1", provider: "Test agent", purpose: "Reply", data: "Draft")
    private var consented = false
    private(set) var modes: [ConversationMessageMode] = []

    func preference() async throws -> AIPreference { AIPreference(disclosure: disclosure, consented: consented) }
    func setConsent(_ consent: Bool, version _: String?) async throws -> AIPreference {
        consented = consent
        return try await preference()
    }
    func pendingMessage(conversationID _: String) async throws -> PendingConversationMessage? { nil }
    func restoreDraft(
        conversationID _: String, sourceRevision _: String?
    ) async throws -> ConversationDraftRestoration { .unavailable }
    func saveDraft(conversationID _: String, sourceRevision _: String?, text _: String) async throws {}
    func removeDraft(conversationID _: String) async throws {}
    func send(conversationID _: String, text _: String) async throws { modes.append(.queue) }
    func steer(conversationID _: String, text _: String) async throws { modes.append(.steer) }
    func retry(conversationID _: String, pending _: PendingConversationMessage) async throws {}
    func discard(conversationID _: String, pending _: PendingConversationMessage) async throws {}
}

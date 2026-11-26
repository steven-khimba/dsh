@testable import DSHOffice
import Foundation
import XCTest

final class WorkComposeTests: XCTestCase {
    func testUnconfirmedSendRetriesExactFrozenRequest() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-compose-tests-\(UUID().uuidString)", isDirectory: true)
        let now = Date(timeIntervalSince1970: 10000)
        let journal = try OperationJournal(
            directory: root.appendingPathComponent("operations", isDirectory: true),
            keyStore: TestProtectedKeyStore(),
            now: { now }
        )
        let drafts = try PrivateDraftStore(
            directory: root.appendingPathComponent("drafts", isDirectory: true),
            keyStore: TestProtectedKeyStore(),
            now: { now }
        )
        let transport = ComposeTransport()
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.example")), transport: transport)
        let repository = LiveConversationComposeRepository(
            api: api,
            tokens: ComposeTokens(),
            userID: "user-1",
            organisationID: "org-1",
            workspaceID: "workspace-1",
            operationJournal: journal,
            draftStore: drafts,
            now: { now }
        )

        await XCTAssertThrowsErrorAsync {
            try await repository.send(conversationID: "conversation_1", text: "  Prepare the brief.  ")
        } verify: { error in
            XCTAssertEqual(error as? ConversationComposeError, .uncertain)
        }
        let loadedPending = try await repository.pendingMessage(conversationID: "conversation_1")
        let pending = try XCTUnwrap(loadedPending)
        XCTAssertEqual(pending.text, "Prepare the brief.")

        try await repository.retry(conversationID: "conversation_1", pending: pending)

        let requests = await transport.requests
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].httpBody, requests[1].httpBody)
        XCTAssertEqual(requests[0].url?.path, "/api/mobile/v1/workspace/conversations/conversation_1/messages")
        let settled = try await repository.pendingMessage(conversationID: "conversation_1")
        XCTAssertNil(settled)
    }

    @MainActor
    func testComposerRequiresDisclosureConsentAndRetainsAmbiguousDraft() async {
        let service = ComposeServiceStub()
        let model = ConversationComposeModel(conversationID: "one", service: service)
        model.draft = "Keep this text"
        var acceptedCount = 0

        await model.load()
        XCTAssertFalse(model.canSend)
        await model.acceptDisclosure()
        XCTAssertTrue(model.canSend)

        let firstAccepted = await model.send { acceptedCount += 1 }
        XCTAssertFalse(firstAccepted)
        XCTAssertEqual(acceptedCount, 0)
        XCTAssertEqual(model.draft, "Keep this text")
        XCTAssertNotNil(model.pendingMessage)

        let retryAccepted = await model.retry {
            XCTAssertTrue(model.draft.isEmpty)
            XCTAssertNil(model.pendingMessage)
            acceptedCount += 1
        }
        XCTAssertTrue(retryAccepted)
        XCTAssertEqual(acceptedCount, 1)
        XCTAssertEqual(model.draft, "")
        XCTAssertNil(model.pendingMessage)
    }

    @MainActor
    func testEncryptedDraftRestoresAfterModelReplacementOnlyAtAuthorisedRevision() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-compose-draft-tests-\(UUID().uuidString)", isDirectory: true)
        let now = Date(timeIntervalSince1970: 20000)
        let keyStore = TestProtectedKeyStore()
        let journal = try OperationJournal(
            directory: root.appendingPathComponent("operations", isDirectory: true),
            keyStore: keyStore,
            now: { now }
        )
        let drafts = try PrivateDraftStore(
            directory: root.appendingPathComponent("drafts", isDirectory: true),
            keyStore: keyStore,
            now: { now }
        )
        let transport = DraftAuthorisingTransport()
        let repository = try LiveConversationComposeRepository(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.example")), transport: transport),
            tokens: ComposeTokens(),
            userID: "user-1",
            organisationID: "org-1",
            workspaceID: "workspace-1",
            operationJournal: journal,
            draftStore: drafts,
            now: { now }
        )
        let first = ConversationComposeModel(conversationID: "one", sourceRevision: "r1", service: repository)
        first.draft = "Unsent private text"
        let saved = await first.persistDraftNow()
        XCTAssertTrue(saved)
        XCTAssertNil(first.draftStatusMessage)

        let restored = ConversationComposeModel(conversationID: "one", sourceRevision: "r1", service: repository)
        await restored.load()
        XCTAssertEqual(restored.draft, "Unsent private text")
        XCTAssertNil(restored.draftStatusMessage)

        await transport.setRevision("r2")
        let changed = ConversationComposeModel(conversationID: "one", sourceRevision: "r1", service: repository)
        await changed.load()
        XCTAssertTrue(changed.draft.isEmpty)
        XCTAssertEqual(changed.draftStatusMessage, "A saved draft was not restored because the conversation changed.")
    }

    func testLaunchDraftRequiresCurrentScopedRevisionAndNeverOverwritesAuthoredText() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-launch-draft-tests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let now = Date(timeIntervalSince1970: 21000)
        let keyStore = TestProtectedKeyStore()
        let drafts = try PrivateDraftStore(
            directory: root.appendingPathComponent("drafts", isDirectory: true),
            keyStore: keyStore,
            now: { now }
        )
        let transport = DraftAuthorisingTransport()
        let repository = try LiveConversationComposeRepository(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.example")), transport: transport),
            tokens: ComposeTokens(),
            userID: "user-1",
            organisationID: "org-1",
            workspaceID: "workspace-1",
            operationJournal: OperationJournal(
                directory: root.appendingPathComponent("operations", isDirectory: true),
                keyStore: keyStore,
                now: { now }
            ),
            draftStore: drafts,
            now: { now }
        )
        try await repository.saveDraft(conversationID: "one", sourceRevision: "r1", text: "Authored locally")
        let disposition = try await repository.installLaunchDraftIfAbsent(
            conversationID: "one", baseRevision: "r1", text: "Generated launch prompt"
        )
        XCTAssertEqual(disposition, .preservedExisting)
        let preserved = try await repository.restoreDraft(conversationID: "one", sourceRevision: "r1")
        XCTAssertEqual(preserved, .restored("Authored locally"))

        try await repository.removeDraft(conversationID: "one")
        await transport.setRevision("r2")
        await XCTAssertThrowsErrorAsync {
            try await repository.installLaunchDraftIfAbsent(
                conversationID: "one", baseRevision: "r1", text: "Stale launch prompt"
            )
        } verify: { error in
            XCTAssertEqual(error as? ConversationComposeError, .invalidReceipt)
        }
        await transport.setRevision("r1")
        let missing = try await repository.restoreDraft(conversationID: "one", sourceRevision: "r1")
        XCTAssertEqual(missing, .unavailable)
        let requests = await transport.requests
        let launchRequest = try XCTUnwrap(requests.first)
        XCTAssertEqual(
            URLComponents(url: try XCTUnwrap(launchRequest.url), resolvingAgainstBaseURL: false)?.queryItems,
            [
                URLQueryItem(name: "limit", value: "1"),
                URLQueryItem(name: "expectedWorkspaceId", value: "workspace-1"),
            ]
        )
    }

    func testDeletionRetiresLaunchWhileHistoryValidationIsInFlight() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-retired-launch-tests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let keyStore = TestProtectedKeyStore()
        let drafts = try PrivateDraftStore(
            directory: root.appendingPathComponent("drafts", isDirectory: true), keyStore: keyStore
        )
        let transport = BlockingDraftAuthorisingTransport()
        let repository = try LiveConversationComposeRepository(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.example")), transport: transport),
            tokens: ComposeTokens(), userID: "user-1", organisationID: "org-1", workspaceID: "workspace-1",
            operationJournal: OperationJournal(
                directory: root.appendingPathComponent("operations", isDirectory: true), keyStore: keyStore
            ),
            draftStore: drafts
        )
        let launch = Task {
            try await repository.installLaunchDraftIfAbsent(
                conversationID: "one", baseRevision: "r1", text: "Generated launch prompt"
            )
        }
        await transport.waitUntilRequested()
        try await repository.clearDeletedConversation(conversationID: "one")
        await transport.release()
        await XCTAssertThrowsErrorAsync { try await launch.value } verify: { error in
            XCTAssertEqual(error as? ConversationComposeError, .invalidReceipt)
        }
        let scope = DraftScope(
            userID: "user-1", organisationID: "org-1", workspaceID: "workspace-1",
            kind: "chat", resourceID: "one"
        )
        let restored = try await drafts.restore(scope: scope, currentRevision: "r1") { true }
        XCTAssertEqual(restored, .unavailable)
    }
}

private struct ComposeTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String {
        "token"
    }
}

private actor ComposeTransport: HTTPTransport {
    private(set) var requests: [URLRequest] = []

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        if requests.count == 1 { throw URLError(.timedOut) }
        let body = try XCTUnwrap(request.httpBody)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let requestID = try XCTUnwrap(object["requestId"] as? String)
        let response = try XCTUnwrap(try HTTPURLResponse(
            url: XCTUnwrap(request.url),
            statusCode: 200,
            httpVersion: nil,
            headerFields: ["X-Office-Organisation": "org-1"]
        ))
        return (Data("{\"requestId\":\"\(requestID)\",\"accepted\":true}".utf8), response)
    }
}

private actor DraftAuthorisingTransport: HTTPTransport {
    private var revision = "r1"
    private(set) var requests: [URLRequest] = []

    func setRevision(_ value: String) {
        revision = value
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let url = try XCTUnwrap(request.url)
        let data: Data
        let headers: [String: String]
        if url.path == "/api/mobile/v1/preferences/ai" {
            data = Data(
                (#"{"disclosure":{"version":"v1","provider":"Provider","purpose":"Generate answers.","#
                    + #""data":"Messages may contain personal data."},"consented":true}"#)
                    .utf8
            )
            headers = [:]
        } else {
            data = Data(
                ("{\"conversationId\":\"one\",\"revision\":\"\(revision)\",\"eventCount\":0,"
                    + "\"items\":[],\"nextBefore\":null,\"richParity\":\"partial\"}")
                    .utf8
            )
            headers = ["X-Office-Organisation": "org-1"]
        }
        let response = try XCTUnwrap(HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: nil,
            headerFields: headers
        ))
        return (data, response)
    }
}

private actor BlockingDraftAuthorisingTransport: HTTPTransport {
    private var requested = false
    private var requestWaiter: CheckedContinuation<Void, Never>?
    private var releaseWaiter: CheckedContinuation<Void, Never>?

    func waitUntilRequested() async {
        guard !requested else { return }
        await withCheckedContinuation { requestWaiter = $0 }
    }

    func release() {
        releaseWaiter?.resume()
        releaseWaiter = nil
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requested = true
        requestWaiter?.resume()
        requestWaiter = nil
        await withCheckedContinuation { releaseWaiter = $0 }
        let data = Data(
            #"{"conversationId":"one","revision":"r1","eventCount":0,"items":[],"nextBefore":null}"#.utf8
        )
        let response = try XCTUnwrap(HTTPURLResponse(
            url: XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
            headerFields: ["X-Office-Organisation": "org-1"]
        ))
        return (data, response)
    }
}

private actor ComposeServiceStub: ConversationComposeServing {
    private let disclosure = AIDisclosure(
        version: "v1",
        provider: "Provider",
        purpose: "Generate answers.",
        data: "Messages may contain personal data."
    )
    private var consented = false
    private var pending: PendingConversationMessage?

    func preference() async throws -> AIPreference {
        AIPreference(disclosure: disclosure, consented: consented)
    }

    func setConsent(_ consent: Bool, version: String?) async throws -> AIPreference {
        if consent, version != disclosure.version { throw ConversationComposeError.invalidReceipt }
        consented = consent
        return AIPreference(disclosure: disclosure, consented: consented)
    }

    func pendingMessage(conversationID _: String) async throws -> PendingConversationMessage? {
        pending
    }

    func restoreDraft(
        conversationID _: String,
        sourceRevision _: String?
    ) async throws -> ConversationDraftRestoration {
        .unavailable
    }

    func saveDraft(conversationID _: String, sourceRevision _: String?, text _: String) async throws {}
    func removeDraft(conversationID _: String) async throws {}

    func send(conversationID _: String, text: String) async throws {
        pending = PendingConversationMessage(requestID: UUID(), text: text, retryable: true)
        throw ConversationComposeError.uncertain
    }

    func retry(conversationID _: String, pending _: PendingConversationMessage) async throws {
        pending = nil
    }

    func discard(conversationID _: String, pending _: PendingConversationMessage) async throws {
        pending = nil
    }
}

@testable import DSHOffice
import Foundation
import XCTest

final class TodoRecoveryTests: XCTestCase {
    func testLinkedConversationsUseExactTaskRevisionAndImmutableWorkspaceScope() async throws {
        let json = #"{"items":[{"id":"ios-linked","title":"Arrange the viewing","#
            + #""createdAt":12,"eventCount":3,"revision":"4"}]}"#
        let body = Data(json.utf8)
        let transport = TodoLinkedConversationTransport(body: body)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-linked-\(UUID().uuidString)")
        let repository = try lifecycleRepository(api: api, root: root, keyStore: TestProtectedKeyStore())
        let task = TodoTask(
            id: "task-1", title: "Arrange viewing", notes: "", dueDate: nil,
            priority: .normal, status: .todo, checklist: [], sources: [], conversations: ["ios-linked"],
            archived: false, revision: 7, createdAt: "2026-11-24T10:00:00.000Z",
            updatedAt: "2026-11-24T10:00:00.000Z"
        )

        let conversations = try await repository.linkedConversations(task: task)

        XCTAssertEqual(conversations.map(\.id), ["ios-linked"])
        let capturedRequest = await transport.request
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertEqual(request.url?.path, "/api/mobile/v1/todo/tasks/task-1/conversations")
        let query = try XCTUnwrap(URLComponents(url: XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: (query.queryItems ?? []).map { ($0.name, $0.value) }), [
            "expectedWorkspaceId": "workspace-1",
            "expectedRevision": "7",
        ])
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Organisation"), "org-1")
    }

    func testLinkedConversationsRejectOwnerItemsOutsideTheTaskLinks() async throws {
        let body = Data(
            #"{"items":[{"id":"ios-other","title":"Other","createdAt":12,"eventCount":3,"revision":"4"}]}"#.utf8
        )
        let transport = TodoLinkedConversationTransport(body: body)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-linked-\(UUID().uuidString)")
        let repository = try lifecycleRepository(api: api, root: root, keyStore: TestProtectedKeyStore())
        let task = TodoTask(
            id: "task-1", title: "Arrange viewing", notes: "", dueDate: nil,
            priority: .normal, status: .todo, checklist: [], sources: [], conversations: ["ios-linked"],
            archived: false, revision: 7, createdAt: "2026-11-24T10:00:00.000Z",
            updatedAt: "2026-11-24T10:00:00.000Z"
        )

        do {
            _ = try await repository.linkedConversations(task: task)
            XCTFail("Expected an invalid owner response")
        } catch {
            XCTAssertEqual(error as? TodoLinkedConversationResponseError, .invalidOwnerResponse)
        }
    }

    func testCreatePersistsExactPayloadBeforeSendAndRetriesSameBytesAndIdentity() async throws {
        let body = #"{"boardRevision":1,"task":{"archived":false,"checklist":[],"conversations":[],"#
            + #""createdAt":"2026-11-24T10:00:00.000Z","dueDate":null,"id":"task-1","notes":"","#
            + #""priority":"normal","revision":1,"sources":[],"status":"todo","title":"Arrange viewing","#
            + #""updatedAt":"2026-11-24T10:00:00.000Z"}}"#
        let transport = TodoRecoveryTransport(successBody: Data(body.utf8))
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-recovery-\(UUID().uuidString)")
        let journal = try OperationJournal(
            directory: root,
            keyStore: TestProtectedKeyStore(),
            now: { Date(timeIntervalSince1970: 10000) }
        )
        let repository = TodoRepository(
            api: api,
            tokens: FixedTokenProvider(),
            userId: "user-1",
            organisationId: "org-1",
            workspaceId: "workspace-1",
            operationJournal: journal,
            now: { Date(timeIntervalSince1970: 10000) }
        )

        do {
            _ = try await repository.create(title: "Arrange viewing")
            XCTFail("Expected the first acknowledgement to be lost")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .uncertain)
        }
        let savedOperation = try await repository.pendingCreate()
        let pending = try XCTUnwrap(savedOperation)
        XCTAssertTrue(pending.retryable)

        let task = try await repository.retryCreate(pending)
        XCTAssertEqual(task.id, "task-1")
        let remainingOperation = try await repository.pendingCreate()
        XCTAssertNil(remainingOperation)
        let requests = await transport.requests
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].httpBody, requests[1].httpBody)
        XCTAssertEqual(
            requests[0].value(forHTTPHeaderField: "Idempotency-Key"),
            pending.requestID.uuidString.lowercased()
        )
        XCTAssertEqual(
            requests[1].value(forHTTPHeaderField: "Idempotency-Key"),
            pending.requestID.uuidString.lowercased()
        )
        XCTAssertEqual(requests.compactMap(\.url).map(queryItems), [
            ["expectedWorkspaceId": "workspace-1"],
            ["expectedWorkspaceId": "workspace-1"],
        ])
    }

    func testLostArchiveAndRestoreAreRetriedWithOnlyTheOwnerFields() async throws {
        try await verifyLifecycleReplay(
            action: .archive, initiallyArchived: false, method: "PATCH",
            expectedBody: #"{"archived":true,"expectedRevision":4}"#
        )
        try await verifyLifecycleReplay(
            action: .restore, initiallyArchived: true, method: "PATCH",
            expectedBody: #"{"archived":false,"expectedRevision":4}"#
        )
    }

    func testLostDeleteStaysRecoverableEvenWhenTheTaskIsGone() async throws {
        try await verifyLifecycleReplay(
            action: .delete, initiallyArchived: true, method: "DELETE",
            expectedBody: #"{"expectedRevision":4}"#
        )
    }

    func testMoveReplaysOriginalBoardRevisionAndExplicitNullAnchorAfterReopening() async throws {
        let task = lifecycleTask(archived: false, revision: 4)
        let body = try JSONEncoder().encode(TodoLifecycleTestResponse(boardRevision: 10, task: task))
        let transport = TodoRecoveryTransport(successBody: body)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-move-\(UUID().uuidString)")
        let keyStore = TestProtectedKeyStore()
        defer { try? FileManager.default.removeItem(at: root) }
        let repository = try lifecycleRepository(api: api, root: root, keyStore: keyStore)
        let request = TodoMoveRequest(expectedRevision: 4, expectedBoardRevision: 9, status: .waiting, beforeId: nil)

        do {
            try await repository.move(task: task, request: request)
            XCTFail("Expected the move acknowledgement to be lost")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .uncertain)
        }
        let reopened = try lifecycleRepository(api: api, root: root, keyStore: keyStore)
        let saved = try await reopened.pendingBoardChanges()
        let pending = try XCTUnwrap(saved.first)
        XCTAssertEqual(pending.action, .move)
        do {
            try await reopened.move(task: task, request: TodoMoveRequest(
                expectedRevision: 4, expectedBoardRevision: 10, status: .done, beforeId: nil
            ))
            XCTFail("An unresolved move must prevent another operation on the same task")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .earlierUpdateNeedsReview)
        }
        try await reopened.retryBoardChange(pending)
        let requests = await transport.requests
        let canonical = #"{"beforeId":null,"expectedBoardRevision":9,"expectedRevision":4,"status":"waiting"}"#
        let expectedBody = Data(canonical.utf8)
        XCTAssertEqual(requests.map(\.httpMethod), ["POST", "POST"])
        let path = "/api/mobile/v1/todo/tasks/task-1/move"
        XCTAssertEqual(requests.map { $0.url?.path }, [path, path])
        XCTAssertEqual(requests.map(\.httpBody), Array(repeating: expectedBody, count: 2))
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") },
                       Array(repeating: pending.requestID.uuidString.lowercased(), count: 2))
    }

    func testSourceVerificationUsesTheExactRevisionIndexAndEncodedReference() async throws {
        let linked = TodoSource(type: "email", id: "provider+id/with=padding", parentId: "shared:mailbox")
        let task = lifecycleTask(archived: false, revision: 4, sources: [linked])
        let encoded = try JSONEncoder().encode(["source": linked])
        let transport = TodoRecoveryTransport(successBody: encoded, loseFirstAcknowledgement: false)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-source-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let repository = try lifecycleRepository(api: api, root: root, keyStore: TestProtectedKeyStore())
        let verified = try await repository.source(task: task, index: 0)
        XCTAssertEqual(verified, linked)
        let requests = await transport.requests
        let request = try XCTUnwrap(requests.first)
        let uri = try XCTUnwrap(request.url)
        let components = try XCTUnwrap(URLComponents(url: uri, resolvingAgainstBaseURL: false))
        XCTAssertEqual(uri.path, "/api/mobile/v1/todo/tasks/task-1/sources/0")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Organisation"), "org-1")
        XCTAssertTrue(try XCTUnwrap(components.percentEncodedQuery).contains("id=provider%2Bid"))
        XCTAssertEqual(components.queryItems, [
            URLQueryItem(name: "revision", value: "4"), URLQueryItem(name: "type", value: "email"),
            URLQueryItem(name: "id", value: linked.id), URLQueryItem(name: "parentId", value: linked.parentId),
        ])
    }

    private func verifyLifecycleReplay(
        action: TodoBoardAction, initiallyArchived: Bool, method: String, expectedBody: String
    ) async throws {
        let task = lifecycleTask(archived: initiallyArchived, revision: 4)
        let response = TodoLifecycleTestResponse(
            boardRevision: 9,
            task: action == .delete ? nil : lifecycleTask(archived: !initiallyArchived, revision: 5)
        )
        let body = try JSONEncoder().encode(response)
        let transport = TodoRecoveryTransport(successBody: body)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-lifecycle-\(UUID().uuidString)")
        let keyStore = TestProtectedKeyStore()
        defer { try? FileManager.default.removeItem(at: root) }
        let repository = try lifecycleRepository(api: api, root: root, keyStore: keyStore)

        do {
            try await repository.changeLifecycle(task: task, action: action)
            XCTFail("Expected the acknowledgement to be lost")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .uncertain)
        }
        let reopened = try lifecycleRepository(api: api, root: root, keyStore: keyStore)
        let saved = try await reopened.pendingBoardChanges()
        let pending = try XCTUnwrap(saved.first)
        XCTAssertEqual(saved.count, 1)
        XCTAssertTrue(pending.retryable)
        XCTAssertEqual(pending.action, action)
        XCTAssertEqual(pending.title, task.title)
        let other = try lifecycleRepository(api: api, root: root, keyStore: keyStore, organisation: "other")
        let otherPending = try await other.pendingBoardChanges()
        XCTAssertTrue(otherPending.isEmpty)

        try await reopened.retryBoardChange(pending)
        let remaining = try await reopened.pendingBoardChanges()
        XCTAssertTrue(remaining.isEmpty)
        let requests = await transport.requests
        XCTAssertEqual(requests.map(\.httpMethod), [method, method])
        XCTAssertEqual(requests.map { $0.url?.path }, Array(repeating: "/api/mobile/v1/todo/tasks/task-1", count: 2))
        XCTAssertEqual(requests.map(\.httpBody), Array(repeating: Data(expectedBody.utf8), count: 2))
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") },
                       Array(repeating: pending.requestID.uuidString.lowercased(), count: 2))
    }

    private func lifecycleRepository(
        api: APIClient, root: URL, keyStore: TestProtectedKeyStore, organisation: String = "org-1"
    ) throws -> TodoRepository {
        try TodoRepository(
            api: api,
            tokens: FixedTokenProvider(),
            userId: "user-1",
            organisationId: organisation,
            workspaceId: "workspace-1",
            operationJournal: OperationJournal(directory: root, keyStore: keyStore)
        )
    }

    private func lifecycleTask(archived: Bool, revision: Int, sources: [TodoSource] = []) -> TodoTask {
        TodoTask(
            id: "task-1", title: "Arrange viewing", notes: "", dueDate: nil,
            priority: .normal, status: .todo, checklist: [], sources: sources, conversations: [],
            archived: archived, revision: revision, createdAt: "2026-11-24T10:00:00.000Z",
            updatedAt: "2026-11-24T10:00:00.000Z"
        )
    }

    private func queryItems(_ url: URL) -> [String: String] {
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        return Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).compactMap { item in
            item.value.map { (item.name, $0) }
        })
    }
}

private struct TodoLifecycleTestResponse: Encodable {
    let boardRevision: Int
    let task: TodoTask?
}

private struct FixedTokenProvider: AccessTokenProviding {
    func validAccessToken() async throws -> String {
        "access-token"
    }
}

private actor TodoRecoveryTransport: HTTPTransport {
    private(set) var requests: [URLRequest] = []
    private let successBody: Data
    private let loseFirstAcknowledgement: Bool

    init(successBody: Data, loseFirstAcknowledgement: Bool = true) {
        self.successBody = successBody
        self.loseFirstAcknowledgement = loseFirstAcknowledgement
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        if loseFirstAcknowledgement, requests.count == 1 { throw URLError(.networkConnectionLost) }
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(HTTPURLResponse(
            url: url,
            statusCode: 201,
            httpVersion: nil,
            headerFields: ["X-Office-Organisation": "org-1"]
        ))
        return (successBody, response)
    }
}

private actor TodoLinkedConversationTransport: HTTPTransport {
    private(set) var request: URLRequest?
    private let body: Data

    init(body: Data) {
        self.body = body
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        self.request = request
        let response = try XCTUnwrap(HTTPURLResponse(
            url: XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
            headerFields: ["X-Office-Organisation": "org-1"]
        ))
        return (body, response)
    }
}

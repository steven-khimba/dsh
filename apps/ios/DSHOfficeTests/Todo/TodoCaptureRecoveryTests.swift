@testable import DSHOffice
import Foundation
import XCTest

final class TodoCaptureRecoveryTests: XCTestCase {
    func testMessageCaptureCrashRetryPreservesTheExactSourceAndWorkspace() async throws {
        let source = TodoSource(type: "message", id: "7", parentId: "ios-conversation")
        let task = task(title: "Reply to vendor", sources: [source])
        let response = try JSONEncoder().encode(TodoCaptureResponse(boardRevision: 1, task: task))
        let transport = CaptureRecoveryTransport(body: response)
        let (repository, root, keyStore) = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: root) }

        do {
            _ = try await repository.capture(title: "Reply to vendor", source: source)
            XCTFail("Expected the first acknowledgement to be lost")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .uncertain)
        }
        let saved = try await repository.pendingCreate()
        let pending = try XCTUnwrap(saved)
        let reopened = try makeRepository(transport: transport, root: root, keyStore: keyStore)
        let recovered = try await reopened.retryCreate(pending)

        XCTAssertEqual(recovered.sources, [source])
        let remaining = try await reopened.pendingCreate()
        XCTAssertNil(remaining)
        let requests = await transport.requests
        let expectedJSON = #"{"sources":[{"id":"7","parentId":"ios-conversation","type":"message"}],"#
            + #""title":"Reply to vendor"}"#
        XCTAssertEqual(requests.map(\.httpBody), [Data(expectedJSON.utf8), Data(expectedJSON.utf8)])
        XCTAssertEqual(
            requests.map { $0.url?.path },
            ["/api/mobile/v1/todo/tasks/from-message", "/api/mobile/v1/todo/tasks/from-message"]
        )
        XCTAssertEqual(requests.compactMap(\.url).map(queryItems), [
            ["expectedWorkspaceId": "workspace-1"],
            ["expectedWorkspaceId": "workspace-1"],
        ])
        let requestID = pending.requestID.uuidString.lowercased()
        XCTAssertEqual(
            requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") },
            [requestID, requestID]
        )
    }

    func testCreateReservationPreventsAReentrantCaptureFromStartingAnotherOperation() async throws {
        let source = TodoSource(type: "message", id: "7", parentId: "ios-conversation")
        let response = try JSONEncoder().encode(TodoCaptureResponse(
            boardRevision: 1,
            task: task(title: "First task", sources: [])
        ))
        let transport = BlockingCaptureTransport(body: response)
        let (repository, root, _) = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: root) }

        let first = Task { try await repository.create(title: "First task") }
        await transport.waitUntilRequested()
        do {
            _ = try await repository.capture(title: "Second task", source: source)
            XCTFail("Expected the active create reservation to reject another operation")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .earlierCreateNeedsReview)
        }
        await transport.release()
        _ = try await first.value
        let requestCount = await transport.requestCount
        XCTAssertEqual(requestCount, 1)
    }

    func testWorkspaceChangeRetainsTheExactCaptureForReview() async throws {
        let transport = WorkspaceChangedCaptureTransport()
        let (repository, root, _) = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = TodoSource(type: "message", id: "7", parentId: "ios-conversation")

        do {
            _ = try await repository.capture(title: "Reply to vendor", source: source)
            XCTFail("Expected the old workspace scope to be rejected")
        } catch {
            XCTAssertEqual(error as? TodoMutationError, .uncertain)
        }

        let pending = try await repository.pendingCreate()
        XCTAssertEqual(pending?.title, "Reply to vendor")
    }

    func testMissingCaptureRouteRetainsTheExactCaptureForADeploymentRetry() async throws {
        let transport = CaptureFailureTransport(status: 404, code: nil)
        let (repository, root, _) = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = TodoSource(type: "message", id: "7", parentId: "ios-conversation")

        await XCTAssertThrowsErrorAsync {
            _ = try await repository.capture(title: "Reply to vendor", source: source)
        } verify: { error in
            XCTAssertEqual(error as? TodoMutationError, .uncertain)
        }

        let pending = try await repository.pendingCreate()
        XCTAssertEqual(pending?.title, "Reply to vendor")
    }

    func testUnavailableMessageSettlesTheDeterministicCaptureFailure() async throws {
        let transport = CaptureFailureTransport(status: 403, code: "source_unavailable")
        let (repository, root, _) = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = TodoSource(type: "message", id: "7", parentId: "ios-conversation")

        do {
            _ = try await repository.capture(title: "Reply to vendor", source: source)
            XCTFail("Expected the unavailable message to be rejected")
        } catch let error as APIClientError {
            guard case let .server(status, envelope) = error else {
                return XCTFail("Expected the owner error envelope")
            }
            XCTAssertEqual(status, 403)
            XCTAssertEqual(envelope.code, "source_unavailable")
        }

        let pending = try await repository.pendingCreate()
        XCTAssertNil(pending)
    }

    private func repository(
        transport: any HTTPTransport
    ) throws -> (TodoRepository, URL, TestProtectedKeyStore) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("todo-capture-\(UUID().uuidString)")
        let keyStore = TestProtectedKeyStore()
        return (try makeRepository(transport: transport, root: root, keyStore: keyStore), root, keyStore)
    }

    private func makeRepository(
        transport: any HTTPTransport,
        root: URL,
        keyStore: TestProtectedKeyStore
    ) throws -> TodoRepository {
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        return try TodoRepository(
            api: api,
            tokens: CaptureTokenProvider(),
            userId: "user-1",
            organisationId: "org-1",
            workspaceId: "workspace-1",
            operationJournal: OperationJournal(directory: root, keyStore: keyStore)
        )
    }

    private func task(title: String, sources: [TodoSource]) -> TodoTask {
        TodoTask(
            id: "task-1", title: title, notes: "", dueDate: nil,
            priority: .normal, status: .todo, checklist: [], sources: sources, conversations: [],
            archived: false, revision: 1, createdAt: "2026-11-24T10:00:00.000Z",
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

private struct TodoCaptureResponse: Encodable {
    let boardRevision: Int
    let task: TodoTask
}

private struct CaptureTokenProvider: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access-token" }
}

private actor CaptureRecoveryTransport: HTTPTransport {
    private(set) var requests: [URLRequest] = []
    private let body: Data

    init(body: Data) {
        self.body = body
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        if requests.count == 1 { throw URLError(.networkConnectionLost) }
        return (body, try response(for: request))
    }
}

private actor BlockingCaptureTransport: HTTPTransport {
    private let body: Data
    private var requested = false
    private var requestWaiter: CheckedContinuation<Void, Never>?
    private var releaseWaiter: CheckedContinuation<Void, Never>?
    private(set) var requestCount = 0

    init(body: Data) {
        self.body = body
    }

    func waitUntilRequested() async {
        guard !requested else { return }
        await withCheckedContinuation { requestWaiter = $0 }
    }

    func release() {
        releaseWaiter?.resume()
        releaseWaiter = nil
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requestCount += 1
        requested = true
        requestWaiter?.resume()
        requestWaiter = nil
        await withCheckedContinuation { releaseWaiter = $0 }
        return (body, try response(for: request))
    }
}

private actor WorkspaceChangedCaptureTransport: HTTPTransport {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let json = #"{"code":"workspace_changed","message":"The private workspace changed.","#
            + #""requestId":"request-1","retryable":false}"#
        let response = try XCTUnwrap(HTTPURLResponse(
            url: XCTUnwrap(request.url), statusCode: 409, httpVersion: nil,
            headerFields: ["X-Office-Organisation": "org-1"]
        ))
        return (Data(json.utf8), response)
    }
}

private actor CaptureFailureTransport: HTTPTransport {
    private let status: Int
    private let code: String?

    init(status: Int, code: String?) {
        self.status = status
        self.code = code
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let body: Data
        if let code {
            let json = #"{"code":"\#(code)","message":"The linked message is unavailable.","#
                + #""requestId":"request-1","retryable":false}"#
            body = Data(json.utf8)
        } else {
            body = Data()
        }
        let response = try XCTUnwrap(HTTPURLResponse(
            url: XCTUnwrap(request.url), statusCode: status, httpVersion: nil,
            headerFields: ["X-Office-Organisation": "org-1"]
        ))
        return (body, response)
    }
}

private func response(for request: URLRequest) throws -> HTTPURLResponse {
    try XCTUnwrap(HTTPURLResponse(
        url: XCTUnwrap(request.url), statusCode: 201, httpVersion: nil,
        headerFields: ["X-Office-Organisation": "org-1"]
    ))
}

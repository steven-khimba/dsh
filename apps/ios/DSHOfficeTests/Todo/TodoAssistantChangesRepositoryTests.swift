@testable import DSHOffice
import Foundation
import XCTest

final class TodoAssistantChangesRepositoryTests: XCTestCase {
    private let receiptID = "A0B1C2D3-E4F5-4678-9ABC-DEF012345678"
    private let currentDate = Date(timeIntervalSince1970: 1_795_521_600)

    func testListAndConversationPreserveTheExactGenerationAndWorkspace() async throws {
        let page = #"{"changes":[{"receiptId":"A0B1C2D3-E4F5-4678-9ABC-DEF012345678","#
            + #""taskId":"task-1","title":"Follow up","createdAt":"2026-11-24T10:00:00Z","#
            + #""undoable":true,"afterRevision":12}],"nextCursor":"next"}"#
        let conversation = #"{"id":"work-1","title":"Vendor","createdAt":1,"eventCount":2,"revision":"3"}"#
        let transport = AssistantChangesTransport(outcomes: [
            .response(status: 200, body: Data(page.utf8)),
            .response(status: 200, body: Data(conversation.utf8)),
        ])
        let context = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: context.root) }

        let result = try await context.repository.assistantChanges(cursor: "cursor-1")
        let change = try XCTUnwrap(result.changes.first)
        let linked = try await context.repository.assistantChangeConversation(change)

        XCTAssertEqual(change.receiptId, receiptID)
        XCTAssertEqual(change.id, "\(receiptID):task-1:12")
        XCTAssertEqual(linked.id, "work-1")
        let requests = await transport.requests
        XCTAssertEqual(requests.map { $0.url?.path }, [
            "/api/mobile/v1/todo/assistant-changes",
            "/api/mobile/v1/todo/assistant-changes/\(receiptID)/conversation",
        ])
        XCTAssertEqual(query(requests[0]), [
            "cursor": "cursor-1", "expectedWorkspaceId": "workspace-1",
        ])
        XCTAssertEqual(query(requests[1]), expectedGenerationQuery)
    }

    func testLostAcknowledgementRetriesTheExactGenerationAndReceiptSpelling() async throws {
        let response = #"{"undone":true,"receiptId":"A0B1C2D3-E4F5-4678-9ABC-DEF012345678","#
            + #""taskId":"task-1","afterRevision":12}"#
        let transport = AssistantChangesTransport(outcomes: [
            .networkFailure,
            .response(status: 200, body: Data(response.utf8)),
        ])
        let context = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: context.root) }

        do {
            _ = try await context.repository.undoAssistantChange(change())
            XCTFail("Expected the acknowledgement to be lost")
        } catch {
            XCTAssertEqual(error as? TodoAssistantChangesError, .uncertain)
        }
        let saved = try await context.repository.pendingAssistantUndos()
        let pending = try XCTUnwrap(saved.first)
        XCTAssertEqual(pending.taskID, "task-1")
        XCTAssertEqual(pending.title, "Follow up")
        XCTAssertEqual(pending.afterRevision, 12)
        let reopened = try makeRepository(
            transport: transport, root: context.root, keyStore: context.keyStore
        )

        let receipt = try await reopened.retryAssistantUndo(pending)

        XCTAssertEqual(receipt.receiptId, receiptID)
        let remaining = try await reopened.pendingAssistantUndos()
        XCTAssertTrue(remaining.isEmpty)
        let requests = await transport.requests
        let expectedPath = "/api/mobile/v1/todo/assistant-changes/\(receiptID)/undo"
        XCTAssertEqual(requests.map { $0.url?.path }, [expectedPath, expectedPath])
        XCTAssertEqual(requests.map(query), [expectedGenerationQuery, expectedGenerationQuery])
        XCTAssertEqual(requests.map(\.httpBody), [Data("{}".utf8), Data("{}".utf8)])
        let requestID = pending.requestID.uuidString.lowercased()
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }, [
            requestID, requestID,
        ])
    }

    func testLegacyMissingRoutePreservesPendingUndoForReview() async throws {
        let transport = AssistantChangesTransport(outcomes: [.response(status: 404, body: Data())])
        let context = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: context.root) }

        do {
            _ = try await context.repository.undoAssistantChange(change())
            XCTFail("Expected the legacy route to be unavailable")
        } catch {
            XCTAssertEqual(error as? TodoAssistantChangesError, .uncertain)
        }

        let pending = try await context.repository.pendingAssistantUndos()
        XCTAssertEqual(pending.map(\.receiptID), [receiptID])
    }

    func testExactOwnerTerminalFailuresSettlePendingUndo() async throws {
        for failure in [(404, "undo_expired"), (409, "undo_conflict")] {
            let transport = AssistantChangesTransport(outcomes: [
                .response(status: failure.0, body: errorBody(code: failure.1)),
            ])
            let context = try repository(transport: transport)
            defer { try? FileManager.default.removeItem(at: context.root) }

            do {
                _ = try await context.repository.undoAssistantChange(change())
                XCTFail("Expected the owner to reject undo")
            } catch let APIClientError.server(status, envelope) {
                XCTAssertEqual(status, failure.0)
                XCTAssertEqual(envelope.code, failure.1)
            } catch {
                XCTFail("Expected the exact owner error, received \(error)")
            }

            let pending = try await context.repository.pendingAssistantUndos()
            XCTAssertTrue(pending.isEmpty)
        }
    }

    func testUndoRemainsAvailableDuringTheLastHourOfOwnerRetention() async throws {
        let body = #"{"undone":true,"receiptId":"\#(receiptID)","taskId":"task-1","afterRevision":12}"#
        let transport = AssistantChangesTransport(outcomes: [.response(status: 200, body: Data(body.utf8))])
        let context = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: context.root) }
        let nearExpiry = TodoAssistantChange(
            receiptId: receiptID, taskId: "task-1", title: "Follow up",
            createdAt: "2026-11-17T12:30:00Z", undoable: true, afterRevision: 12
        )

        let receipt = try await context.repository.undoAssistantChange(nearExpiry)

        XCTAssertTrue(receipt.undone)
    }

    func testClientDoesNotJournalPastOwnerRetention() async throws {
        let transport = AssistantChangesTransport(outcomes: [])
        let context = try repository(transport: transport)
        defer { try? FileManager.default.removeItem(at: context.root) }
        let expired = TodoAssistantChange(
            receiptId: receiptID, taskId: "task-1", title: "Follow up",
            createdAt: "2026-11-17T00:00:00Z", undoable: true, afterRevision: 12
        )

        do {
            _ = try await context.repository.undoAssistantChange(expired)
            XCTFail("Expected the client retry window to be expired")
        } catch {
            XCTAssertEqual(error as? TodoAssistantChangesError, .retryWindowExpired)
        }

        let pending = try await context.repository.pendingAssistantUndos()
        let requests = await transport.requests
        XCTAssertTrue(pending.isEmpty)
        XCTAssertTrue(requests.isEmpty)
    }

    private var expectedGenerationQuery: [String: String] {
        [
            "expectedWorkspaceId": "workspace-1",
            "expectedTaskId": "task-1",
            "expectedAfterRevision": "12",
        ]
    }

    private func change() -> TodoAssistantChange {
        TodoAssistantChange(
            receiptId: receiptID, taskId: "task-1", title: "Follow up",
            createdAt: "2026-11-24T10:00:00Z", undoable: true, afterRevision: 12
        )
    }

    private func repository(transport: any HTTPTransport) throws -> AssistantRepositoryContext {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("todo-assistant-changes-\(UUID().uuidString)")
        let keyStore = TestProtectedKeyStore()
        return AssistantRepositoryContext(
            repository: try makeRepository(transport: transport, root: root, keyStore: keyStore),
            root: root,
            keyStore: keyStore
        )
    }

    private func makeRepository(
        transport: any HTTPTransport,
        root: URL,
        keyStore: TestProtectedKeyStore
    ) throws -> TodoAssistantChangesRepository {
        let fixedTime = currentDate
        let api = try APIClient(
            baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport
        )
        return try TodoAssistantChangesRepository(
            api: api,
            tokens: AssistantChangesTokenProvider(),
            userID: "user-1",
            organisationID: "org-1",
            workspaceID: "workspace-1",
            operationJournal: OperationJournal(
                directory: root, keyStore: keyStore, now: { fixedTime }
            ),
            now: { fixedTime }
        )
    }

    private func query(_ request: URLRequest) -> [String: String] {
        let components = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        return Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).compactMap { item in
            item.value.map { (item.name, $0) }
        })
    }

    private func errorBody(code: String) -> Data {
        let value = #"{"code":"\#(code)","message":"Undo unavailable.","requestId":"request-1","retryable":false}"#
        return Data(value.utf8)
    }
}

private struct AssistantRepositoryContext {
    let repository: TodoAssistantChangesRepository
    let root: URL
    let keyStore: TestProtectedKeyStore
}

private struct AssistantChangesTokenProvider: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access-token" }
}

private enum AssistantChangesOutcome: Sendable {
    case networkFailure
    case response(status: Int, body: Data)
}

private actor AssistantChangesTransport: HTTPTransport {
    private var outcomes: [AssistantChangesOutcome]
    private(set) var requests: [URLRequest] = []

    init(outcomes: [AssistantChangesOutcome]) {
        self.outcomes = outcomes
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !outcomes.isEmpty else { throw APIClientError.invalidResponse }
        switch outcomes.removeFirst() {
        case .networkFailure:
            throw URLError(.networkConnectionLost)
        case let .response(status, body):
            let response = try XCTUnwrap(HTTPURLResponse(
                url: XCTUnwrap(request.url), statusCode: status, httpVersion: nil,
                headerFields: ["X-Office-Organisation": "org-1"]
            ))
            return (body, response)
        }
    }
}

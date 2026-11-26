@testable import DSHOffice
import Foundation
import XCTest

final class TodoConversationLaunchRepositoryTests: XCTestCase {
    private let taskID = "11111111-1111-4111-8111-111111111111"

    func testContextUsesImmutableWorkspaceTaskAndRevisionScope() async throws {
        let body = #"{"properties":[{"id":"property-1","title":"Oak House"}],"revision":5}"#
        let transport = ConversationLaunchTransport(outcomes: [
            .response(status: 200, body: Data(body.utf8)),
        ])
        let draftStore = ConversationLaunchDraftStore()
        let context = try repository(transport: transport, draftStore: draftStore)
        defer { try? FileManager.default.removeItem(at: context.root) }

        let result = try await context.repository.conversationContext(for: task())

        XCTAssertEqual(result.properties.first?.title, "Oak House")
        let recordedRequest = await transport.requests.first
        let request = try XCTUnwrap(recordedRequest)
        XCTAssertEqual(request.url?.path, "/api/mobile/v1/todo/tasks/\(taskID)/conversation-context")
        XCTAssertEqual(query(request), [
            "expectedWorkspaceId": "workspace-1",
            "expectedRevision": "5",
        ])
    }

    func testLostAcknowledgementRetriesTheExactLaunchAndInstallsDraft() async throws {
        let transport = ConversationLaunchTransport(outcomes: [
            .networkFailure,
            .response(status: 200, body: launchResponse(propertyID: "property-1")),
        ])
        let draftStore = ConversationLaunchDraftStore()
        let context = try repository(transport: transport, draftStore: draftStore)
        defer { try? FileManager.default.removeItem(at: context.root) }

        do {
            _ = try await context.repository.launchConversation(for: task(), propertyID: "property-1")
            XCTFail("Expected the acknowledgement to be lost")
        } catch {
            XCTAssertEqual(error as? TodoConversationLaunchError, .uncertain)
        }
        let saved = try await context.repository.pendingConversationLaunches()
        let pending = try XCTUnwrap(saved.first)
        XCTAssertEqual(pending.title, "Call buyer")
        XCTAssertEqual(pending.expectedRevision, 5)
        XCTAssertEqual(pending.propertyID, "property-1")
        let reopened = try makeRepository(
            transport: transport,
            draftStore: draftStore,
            root: context.root,
            keyStore: context.keyStore
        )

        let result = try await reopened.retryConversationLaunch(pending)

        XCTAssertEqual(result.conversation.id, expectedConversationID(propertyID: "property-1"))
        XCTAssertEqual(result.taskRevision, 6)
        XCTAssertTrue(result.draftPrepared)
        let remaining = try await reopened.pendingConversationLaunches()
        XCTAssertTrue(remaining.isEmpty)
        let requests = await transport.requests
        XCTAssertEqual(requests.map(\.httpBody), [requests[0].httpBody, requests[0].httpBody])
        XCTAssertEqual(requests.map { $0.url?.path }, [
            "/api/mobile/v1/todo/tasks/\(taskID)/conversation-launches",
            "/api/mobile/v1/todo/tasks/\(taskID)/conversation-launches",
        ])
        let requestID = pending.requestID.uuidString.lowercased()
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }, [
            requestID, requestID,
        ])
        let wire = try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[0].httpBody))
            as? [String: Any]
        XCTAssertEqual(wire?["requestId"] as? String, requestID)
        XCTAssertEqual(wire?["expectedWorkspaceId"] as? String, "workspace-1")
        XCTAssertEqual(wire?["expectedRevision"] as? Int, 5)
        XCTAssertEqual(wire?["propertyId"] as? String, "property-1")
    }

    func testCommittedDraftWriteFailurePreservesJournalWithoutOverwritingOnRetry() async throws {
        let transport = ConversationLaunchTransport(outcomes: [
            .response(status: 200, body: launchResponse()),
            .response(status: 200, body: launchResponse()),
        ])
        let draftStore = ConversationLaunchDraftStore(installThenThrowOnce: true)
        let context = try repository(transport: transport, draftStore: draftStore)
        defer { try? FileManager.default.removeItem(at: context.root) }

        do {
            _ = try await context.repository.launchConversation(for: task(), propertyID: nil)
            XCTFail("Expected protected persistence to fail")
        } catch {
            XCTAssertEqual(error as? TodoConversationLaunchError, .uncertain)
        }
        let saved = try await context.repository.pendingConversationLaunches()
        let pending = try XCTUnwrap(saved.first)

        let recovered = try await context.repository.retryConversationLaunch(pending)

        XCTAssertTrue(recovered.draftPrepared)
        let draft = await draftStore.savedDraft(
            conversationID: expectedConversationID(propertyID: nil)
        )
        XCTAssertEqual(draft?.text, "Draft a concise follow-up.")
        XCTAssertEqual(draft?.baseRevision, "0")
        let writeCount = await draftStore.writeCount
        let attemptCount = await draftStore.attemptCount
        XCTAssertEqual(writeCount, 1)
        XCTAssertEqual(attemptCount, 2)
        let remaining = try await context.repository.pendingConversationLaunches()
        XCTAssertTrue(remaining.isEmpty)
    }

    func testInvalidAcknowledgementKeepsExactLaunchForReview() async throws {
        let invalid = launchResponse(conversationID: "ios-substituted")
        let transport = ConversationLaunchTransport(outcomes: [
            .response(status: 200, body: invalid),
        ])
        let draftStore = ConversationLaunchDraftStore()
        let context = try repository(transport: transport, draftStore: draftStore)
        defer { try? FileManager.default.removeItem(at: context.root) }

        do {
            _ = try await context.repository.launchConversation(for: task(), propertyID: nil)
            XCTFail("Expected the mismatched task revision to be rejected")
        } catch {
            XCTAssertEqual(error as? TodoConversationLaunchError, .invalidOwnerResponse)
        }

        let pending = try await context.repository.pendingConversationLaunches()
        XCTAssertEqual(pending.map(\.taskID), [taskID])
        let attemptCount = await draftStore.attemptCount
        XCTAssertEqual(attemptCount, 0)
    }

    func testCommittedReplayAfterLaterTaskEditsAcceptsOnlyANullDraft() async throws {
        let replay = #"{"conversation":{"id":"ios-92mxr4g7-wuGVnHTQjKMT1zKV3new_zE8JhnFasiVFg","#
            + #""title":"Call buyer","createdAt":1,"#
            + #""eventCount":0,"revision":"0"},"taskRevision":8,"draft":null}"#
        let transport = ConversationLaunchTransport(outcomes: [
            .response(status: 200, body: Data(replay.utf8)),
        ])
        let draftStore = ConversationLaunchDraftStore()
        let context = try repository(transport: transport, draftStore: draftStore)
        defer { try? FileManager.default.removeItem(at: context.root) }

        let result = try await context.repository.launchConversation(for: task(), propertyID: nil)

        XCTAssertEqual(result.taskRevision, 8)
        XCTAssertFalse(result.draftPrepared)
        let pending = try await context.repository.pendingConversationLaunches()
        let attemptCount = await draftStore.attemptCount
        XCTAssertTrue(pending.isEmpty)
        XCTAssertEqual(attemptCount, 0)
    }

    private func task() -> TodoTask {
        TodoTask(
            id: taskID, title: "Call buyer", notes: "", dueDate: nil,
            priority: .normal, status: .todo, checklist: [], sources: [], conversations: [],
            archived: false, revision: 5, createdAt: "2026-11-24T10:00:00Z",
            updatedAt: "2026-11-24T10:00:00Z"
        )
    }

    private func launchResponse(
        taskRevision: Int = 6,
        propertyID: String? = nil,
        conversationID: String? = nil
    ) -> Data {
        let identity = conversationID ?? expectedConversationID(propertyID: propertyID)
        let value = #"{"conversation":{"id":"\#(identity)","title":"Call buyer","createdAt":1,"#
            + #""eventCount":0,"revision":"0"},"taskRevision":\#(taskRevision),"#
            + #""draft":{"text":"Draft a concise follow-up.","baseRevision":"0"}}"#
        return Data(value.utf8)
    }

    private func expectedConversationID(propertyID: String?) -> String {
        propertyID == nil
            ? "ios-92mxr4g7-wuGVnHTQjKMT1zKV3new_zE8JhnFasiVFg"
            : "ios-ULn4gJSCmsl0NUYXe2pCbK-yhDAv5Re00DHUdAxQJfY"
    }

    private func repository(
        transport: any HTTPTransport,
        draftStore: any TodoConversationLaunchDraftStoring
    ) throws -> ConversationLaunchRepositoryContext {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("todo-conversation-launch-\(UUID().uuidString)")
        let keyStore = TestProtectedKeyStore()
        return ConversationLaunchRepositoryContext(
            repository: try makeRepository(
                transport: transport, draftStore: draftStore, root: root, keyStore: keyStore
            ),
            root: root,
            keyStore: keyStore
        )
    }

    private func makeRepository(
        transport: any HTTPTransport,
        draftStore: any TodoConversationLaunchDraftStoring,
        root: URL,
        keyStore: TestProtectedKeyStore
    ) throws -> TodoConversationLaunchRepository {
        let requestID = try XCTUnwrap(
            UUID(uuidString: "22222222-2222-4222-8222-222222222222")
        )
        let api = try APIClient(
            baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport
        )
        return try TodoConversationLaunchRepository(
            api: api,
            tokens: ConversationLaunchTokenProvider(),
            userID: "user-1",
            organisationID: "org-1",
            workspaceID: "workspace-1",
            operationJournal: OperationJournal(directory: root, keyStore: keyStore),
            draftStore: draftStore,
            makeRequestID: { requestID }
        )
    }

    private func query(_ request: URLRequest) -> [String: String] {
        let components = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        return Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).compactMap { item in
            item.value.map { (item.name, $0) }
        })
    }
}

private struct ConversationLaunchRepositoryContext {
    let repository: TodoConversationLaunchRepository
    let root: URL
    let keyStore: TestProtectedKeyStore
}

private struct ConversationLaunchTokenProvider: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access-token" }
}

private enum ConversationLaunchOutcome: Sendable {
    case networkFailure
    case response(status: Int, body: Data)
}

private actor ConversationLaunchTransport: HTTPTransport {
    private var outcomes: [ConversationLaunchOutcome]
    private(set) var requests: [URLRequest] = []

    init(outcomes: [ConversationLaunchOutcome]) {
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

private struct SavedLaunchDraft: Equatable {
    let baseRevision: String
    let text: String
}

private actor ConversationLaunchDraftStore: TodoConversationLaunchDraftStoring {
    private var drafts: [String: SavedLaunchDraft] = [:]
    private var installThenThrowOnce: Bool
    private(set) var attemptCount = 0
    private(set) var writeCount = 0

    init(installThenThrowOnce: Bool = false) {
        self.installThenThrowOnce = installThenThrowOnce
    }

    func installLaunchDraftIfAbsent(
        conversationID: String,
        baseRevision: String,
        text: String
    ) async throws -> TodoConversationLaunchDraftDisposition {
        attemptCount += 1
        if drafts[conversationID] != nil { return .preservedExisting }
        drafts[conversationID] = SavedLaunchDraft(baseRevision: baseRevision, text: text)
        writeCount += 1
        if installThenThrowOnce {
            installThenThrowOnce = false
            throw URLError(.cannotWriteToFile)
        }
        return .installed
    }

    func savedDraft(conversationID: String) -> SavedLaunchDraft? {
        drafts[conversationID]
    }
}

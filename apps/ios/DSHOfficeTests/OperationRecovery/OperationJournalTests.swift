@testable import DSHOffice
import Foundation
import XCTest

final class OperationJournalTests: XCTestCase {
    func testRetainsExactRetryIdentityAndRejectsPayloadOrScopeReuse() async throws {
        let fixture = try OperationFixture()
        let now = Date(timeIntervalSince1970: 10000)
        let journal = try fixture.journal(now: now)
        let requestID = UUID()
        let payload = Data(#"{"title":"Arrange viewing"}"#.utf8)
        let operation = try await journal.begin(
            scope: fixture.scope,
            requestID: requestID,
            payload: payload,
            baseRevision: "4",
            retryDeadline: now.addingTimeInterval(120)
        )
        let repeated = try await journal.begin(
            scope: fixture.scope,
            requestID: requestID,
            payload: payload,
            baseRevision: "4",
            retryDeadline: now.addingTimeInterval(300)
        )
        XCTAssertEqual(
            repeated, operation, "An existing request keeps its original deadline and fingerprint"
        )
        XCTAssertEqual(operation.payload, payload)
        let pending = try await journal.pending(scope: fixture.scope)
        XCTAssertEqual(pending, [operation])
        let decision = try await journal.decision(
            requestID: requestID, scope: fixture.scope, payload: payload
        )
        XCTAssertEqual(decision, .retryExact(operation))

        await XCTAssertThrowsErrorAsync {
            try await journal.decision(
                requestID: requestID,
                scope: fixture.scope,
                payload: Data(#"{"title":"Different"}"#.utf8)
            )
        } verify: { error in
            XCTAssertEqual(error as? OperationJournalError, .requestIdentityConflict)
        }
        await XCTAssertThrowsErrorAsync {
            try await journal.begin(
                scope: OperationScope(
                    userID: "user-1", organisationID: "org-2", workspaceID: "workspace-1",
                    owner: "todo", resourceID: "task-new"
                ),
                requestID: requestID,
                payload: payload,
                baseRevision: "4",
                retryDeadline: now.addingTimeInterval(120)
            )
        } verify: { error in
            XCTAssertEqual(error as? OperationJournalError, .requestIdentityConflict)
        }
    }

    func testExpiredOperationRequiresReviewAndIsNeverRetriedImplicitly() async throws {
        let fixture = try OperationFixture()
        let initial = Date(timeIntervalSince1970: 20000)
        let payload = Data("send-email".utf8)
        let requestID = UUID()
        let journal = try fixture.journal(now: initial)
        let operation = try await journal.begin(
            scope: fixture.scope,
            requestID: requestID,
            payload: payload,
            baseRevision: nil,
            retryDeadline: initial.addingTimeInterval(60)
        )
        let later = try fixture.journal(now: initial.addingTimeInterval(61))
        let expired = try await later.decision(
            requestID: requestID, scope: fixture.scope, payload: payload
        )
        XCTAssertEqual(expired, .reviewRequired(operation))
        try await later.settle(requestID: requestID)
        let settled = try await later.decision(
            requestID: requestID, scope: fixture.scope, payload: payload
        )
        XCTAssertEqual(settled, .unavailable)
    }

    func testOwnerScopeDiscoveryRetainsResourceIdentifiers() async throws {
        let fixture = try OperationFixture()
        let now = Date(timeIntervalSince1970: 15000)
        let journal = try fixture.journal(now: now)
        for resourceID in ["task-1", "task-2"] {
            try await journal.begin(
                scope: OperationScope(
                    userID: "user-1", organisationID: "org-1", workspaceID: "workspace-1",
                    owner: "todo", resourceID: resourceID
                ),
                requestID: UUID(), payload: Data(resourceID.utf8), baseRevision: "1",
                retryDeadline: now.addingTimeInterval(60)
            )
        }
        try await journal.begin(
            scope: OperationScope(
                userID: "user-1", organisationID: "org-1", workspaceID: "workspace-1",
                owner: "calendar", resourceID: "event-1"
            ),
            requestID: UUID(), payload: Data("event".utf8), baseRevision: "1",
            retryDeadline: now.addingTimeInterval(60)
        )

        let pending = try await journal.pending(
            userID: "user-1", organisationID: "org-1", workspaceID: "workspace-1", owner: "todo"
        )
        XCTAssertEqual(Set(pending.map(\.scope.resourceID)), ["task-1", "task-2"])
    }

    func testRejectsInvalidDeadlineAndOversizedPayloadBeforePersistence() async throws {
        let fixture = try OperationFixture()
        let now = Date(timeIntervalSince1970: 25000)
        let journal = try OperationJournal(
            directory: fixture.operationDirectory,
            keyStore: fixture.keyStore,
            maximumPayloadBytes: 4,
            now: { now }
        )
        await XCTAssertThrowsErrorAsync {
            try await journal.begin(
                scope: fixture.scope, requestID: UUID(), payload: Data("large".utf8), baseRevision: nil,
                retryDeadline: now.addingTimeInterval(30)
            )
        } verify: { error in
            XCTAssertEqual(error as? OperationJournalError, .payloadTooLarge)
        }
        await XCTAssertThrowsErrorAsync {
            try await journal.begin(
                scope: fixture.scope, requestID: UUID(), payload: Data("ok".utf8), baseRevision: nil,
                retryDeadline: now
            )
        } verify: { error in
            XCTAssertEqual(error as? OperationJournalError, .invalidDeadline)
        }
        XCTAssertTrue(
            try (FileManager.default.contentsOfDirectory(atPath: fixture.operationDirectory.path)).isEmpty
        )
    }

    func testScopePurgeAndTamperDetection() async throws {
        let fixture = try OperationFixture()
        let now = Date(timeIntervalSince1970: 30000)
        let journal = try fixture.journal(now: now)
        let keepScope = OperationScope(
            userID: "user-2", organisationID: "org-1", workspaceID: "workspace-2",
            owner: "crm", resourceID: "property-1"
        )
        let removeID = UUID()
        let keepID = UUID()
        try await journal.begin(
            scope: fixture.scope, requestID: removeID, payload: Data("one".utf8), baseRevision: "1",
            retryDeadline: now.addingTimeInterval(60)
        )
        try await journal.begin(
            scope: keepScope, requestID: keepID, payload: Data("two".utf8), baseRevision: "1",
            retryDeadline: now.addingTimeInterval(60)
        )
        try await journal.purge(userID: fixture.scope.userID)
        let removed = try await journal.decision(
            requestID: removeID, scope: fixture.scope, payload: Data("one".utf8)
        )
        XCTAssertEqual(removed, .unavailable)
        guard
            case .retryExact = try await journal.decision(
                requestID: keepID, scope: keepScope, payload: Data("two".utf8)
            )
        else { return XCTFail("Expected another account's operation to remain") }

        let record = try XCTUnwrap(
            FileManager.default.contentsOfDirectory(
                at: fixture.operationDirectory,
                includingPropertiesForKeys: nil
            ).first
        )
        var ciphertext = try Data(contentsOf: record)
        ciphertext[ciphertext.index(before: ciphertext.endIndex)] ^= 0x01
        try ciphertext.write(to: record)
        await XCTAssertThrowsErrorAsync {
            _ = try await journal.decision(requestID: keepID, scope: keepScope, payload: Data("two".utf8))
        } verify: { error in
            XCTAssertEqual(error as? EncryptedFileVaultError, .corruptRecord)
        }
    }
}

private struct OperationFixture {
    let root: URL
    let keyStore = TestProtectedKeyStore()
    let scope = OperationScope(
        userID: "user-1",
        organisationID: "org-1",
        workspaceID: "workspace-1",
        owner: "todo",
        resourceID: "task-new"
    )

    init() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-operation-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    var operationDirectory: URL {
        root.appendingPathComponent("operations", isDirectory: true)
    }

    func journal(now: Date) throws -> OperationJournal {
        try OperationJournal(directory: operationDirectory, keyStore: keyStore, now: { now })
    }
}

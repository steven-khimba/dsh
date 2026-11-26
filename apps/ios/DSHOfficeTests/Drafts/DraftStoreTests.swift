@testable import DSHOffice
import Foundation
import XCTest

final class DraftStoreTests: XCTestCase {
    func testRestoresOnlyMatchingAuthorisedScopeAndRevision() async throws {
        let fixture = try Fixture()
        let savedAt = Date(timeIntervalSince1970: 1000)
        let store = try fixture.drafts(now: savedAt)
        let scope = fixture.scope(resourceID: "property-1")
        let other = fixture.scope(resourceID: "property-2")
        try await store.save(
            scope: scope, baseRevision: "7", authoredContent: Data("Edited notes".utf8)
        )

        let restored = try await store.restore(scope: scope, currentRevision: "7") { true }
        guard case let .available(draft) = restored else {
            return XCTFail("Expected the eligible draft")
        }
        XCTAssertEqual(draft.authoredContent, Data("Edited notes".utf8))
        let unrelated = try await store.restore(scope: other, currentRevision: "7") { true }
        XCTAssertEqual(unrelated, .unavailable)
        let changed = try await store.restore(scope: scope, currentRevision: "8") { true }
        XCTAssertEqual(changed, .revisionChanged(updatedAt: savedAt))
    }

    func testExpiredAndUnauthorizedDraftsArePurged() async throws {
        let fixture = try Fixture()
        let initial = Date(timeIntervalSince1970: 2000)
        let scope = fixture.scope(resourceID: "person-1")
        let store = try fixture.drafts(now: initial)
        try await store.save(scope: scope, baseRevision: "1", authoredContent: Data("Private".utf8))

        let expiredStore = try fixture.drafts(
            now: initial.addingTimeInterval(PrivateDraftStore.retention + 1)
        )
        let expired = try await expiredStore.restore(scope: scope, currentRevision: "1") { true }
        XCTAssertEqual(expired, .unavailable)
        let removedExpiry = try await expiredStore.restore(scope: scope, currentRevision: "1") { true }
        XCTAssertEqual(removedExpiry, .unavailable)

        let second = fixture.scope(resourceID: "person-2")
        try await store.save(scope: second, baseRevision: "2", authoredContent: Data("Remove me".utf8))
        let unauthorized = try await store.restore(scope: second, currentRevision: "2") { false }
        XCTAssertEqual(unauthorized, .unauthorized)
        let removedUnauthorized = try await store.restore(scope: second, currentRevision: "2") { true }
        XCTAssertEqual(removedUnauthorized, .unavailable)
    }

    func testPurgingOneAccountScopePreservesAnother() async throws {
        let fixture = try Fixture()
        let store = try fixture.drafts(now: Date(timeIntervalSince1970: 3000))
        let first = fixture.scope(resourceID: "one")
        let second = DraftScope(
            userID: "other-user",
            organisationID: first.organisationID,
            workspaceID: first.workspaceID,
            kind: first.kind,
            resourceID: "two"
        )
        try await store.save(scope: first, baseRevision: "1", authoredContent: Data("first".utf8))
        try await store.save(scope: second, baseRevision: "1", authoredContent: Data("second".utf8))
        try await store.purge(userID: first.userID)

        let removed = try await store.restore(scope: first, currentRevision: "1") { true }
        XCTAssertEqual(removed, .unavailable)
        let otherResult = try await store.restore(scope: second, currentRevision: "1") { true }
        guard case let .available(remaining) = otherResult else {
            return XCTFail("Expected the other account draft to remain")
        }
        XCTAssertEqual(remaining.authoredContent, Data("second".utf8))
    }

    func testRejectsTamperedCiphertextAndOversizedDrafts() async throws {
        let fixture = try Fixture()
        let store = try fixture.drafts(now: Date(timeIntervalSince1970: 4000), maximumDraftBytes: 8)
        let scope = fixture.scope(resourceID: "tamper")
        await XCTAssertThrowsErrorAsync {
            try await store.save(
                scope: scope, baseRevision: "1", authoredContent: Data(repeating: 1, count: 9)
            )
        } verify: { error in
            XCTAssertEqual(error as? EncryptedFileVaultError, .recordTooLarge)
        }
        try await store.save(scope: scope, baseRevision: "1", authoredContent: Data("private".utf8))
        let record = try XCTUnwrap(
            FileManager.default.contentsOfDirectory(
                at: fixture.draftDirectory,
                includingPropertiesForKeys: nil
            ).first
        )
        var ciphertext = try Data(contentsOf: record)
        ciphertext[ciphertext.startIndex] ^= 0xFF
        try ciphertext.write(to: record)

        await XCTAssertThrowsErrorAsync {
            _ = try await store.restore(scope: scope, currentRevision: "1") { true }
        } verify: { error in
            XCTAssertEqual(error as? EncryptedFileVaultError, .corruptRecord)
        }
    }

    func testConcurrentInstallIfAbsentKeepsExactlyOneDraft() async throws {
        let fixture = try Fixture()
        let store = try fixture.drafts(now: Date(timeIntervalSince1970: 5000))
        let scope = fixture.scope(resourceID: "launch")
        let installed = try await withThrowingTaskGroup(of: Bool.self) { group in
            for index in 0 ..< 20 {
                group.addTask {
                    try await store.installIfAbsent(
                        scope: scope,
                        baseRevision: "r1",
                        authoredContent: Data("draft-\(index)".utf8)
                    )
                }
            }
            var results: [Bool] = []
            for try await result in group { results.append(result) }
            return results
        }

        XCTAssertEqual(installed.filter { $0 }.count, 1)
        let restored = try await store.restore(scope: scope, currentRevision: "r1") { true }
        guard case let .available(draft) = restored else {
            return XCTFail("Expected the installed draft")
        }
        XCTAssertTrue(String(decoding: draft.authoredContent, as: UTF8.self).hasPrefix("draft-"))
    }
}

private struct Fixture {
    let root: URL
    let keyStore = TestProtectedKeyStore()

    init() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-draft-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    var draftDirectory: URL {
        root.appendingPathComponent("drafts", isDirectory: true)
    }

    func drafts(now: Date, maximumDraftBytes: Int = 1024) throws -> PrivateDraftStore {
        try PrivateDraftStore(
            directory: draftDirectory,
            keyStore: keyStore,
            maximumDraftBytes: maximumDraftBytes,
            now: { now }
        )
    }

    func scope(resourceID: String) -> DraftScope {
        DraftScope(
            userID: "user-1",
            organisationID: "org-1",
            workspaceID: "workspace-1",
            kind: "property-notes",
            resourceID: resourceID
        )
    }
}

final class TestProtectedKeyStore: ProtectedKeyStoring, @unchecked Sendable {
    let key = Data(repeating: 0x2A, count: 32)
    func loadOrCreateKey() throws -> Data {
        key
    }
}

func XCTAssertThrowsErrorAsync(
    _ expression: () async throws -> some Sendable,
    verify: (Error) -> Void,
    file: StaticString = #filePath,
    line: UInt = #line
) async {
    do {
        _ = try await expression()
        XCTFail("Expected an error", file: file, line: line)
    } catch {
        verify(error)
    }
}

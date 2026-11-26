@testable import DSHOffice
import Foundation
import XCTest

final class ProtectedDocumentStoreTests: XCTestCase {
    func testValidatesDigestAndSeparatesScopeCleanup() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("reagent-document-tests-\(UUID().uuidString)", isDirectory: true)
        let store = try ProtectedDocumentStore(root: root)
        let data = Data("private document".utf8)
        let first = DocumentStorageScope(userID: "one", organisationID: "org", workspaceID: "work")
        let second = DocumentStorageScope(userID: "two", organisationID: "org", workspaceID: "work")
        let firstURL = try await store.store(
            data, filename: "one.pdf", expectedBytes: data.count,
            expectedDigest: ProtectedDocumentStore.digest(data), scope: first
        )
        let secondURL = try await store.store(
            data, filename: "two.pdf", expectedBytes: data.count,
            expectedDigest: ProtectedDocumentStore.digest(data), scope: second
        )
        await store.purge(scope: first)
        XCTAssertFalse(FileManager.default.fileExists(atPath: firstURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: secondURL.path))

        await XCTAssertThrowsErrorAsync {
            _ = try await store.store(
                data, filename: "bad.pdf", expectedBytes: data.count,
                expectedDigest: String(repeating: "0", count: 64), scope: second
            )
        } verify: { error in
            XCTAssertEqual(error as? DocumentConsumerError, .contentChanged)
        }
    }

    func testExactDownloadRejectsTamperedBody() async throws {
        let file = WorkspaceFile(
            id: UUID(), filename: "report.pdf", contentType: "application/pdf", bytes: 4,
            digest: ProtectedDocumentStore.digest(Data("good".utf8)), kind: .generated,
            version: 7, createdAt: 1
        )
        let client = try DocumentDownloadClient(
            baseURL: XCTUnwrap(URL(string: "https://office.example")), tokens: DocumentTestTokens(),
            organisationID: "org-1", transport: TamperedDocumentTransport(file: file)
        )
        await XCTAssertThrowsErrorAsync {
            _ = try await client.exactContent(file)
        } verify: { error in
            XCTAssertEqual(error as? DocumentConsumerError, .contentChanged)
        }
    }
}

private struct DocumentTestTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String {
        "token"
    }
}

private struct TamperedDocumentTransport: HTTPTransport {
    let file: WorkspaceFile

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Organisation"), "org-1")
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: nil,
            headerFields: [
                "X-Office-Organisation": "org-1",
                "X-Office-File-Revision": String(file.version),
                "X-Office-File-Digest": file.digest,
                "Content-Length": String(file.bytes),
                "Content-Type": file.contentType,
            ]
        ))
        return (Data("evil".utf8), response)
    }
}

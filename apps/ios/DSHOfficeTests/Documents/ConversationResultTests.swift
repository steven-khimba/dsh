@testable import DSHOffice
import Foundation
import Testing

struct ConversationResultTests {
    @Test func verifiesTheExactScopedResultAndItsAttachmentName() async throws {
        let fixture = try ResultNetworkFixture()
        let client = DocumentDownloadClient(
            baseURL: fixture.origin, tokens: ResultTokens(), organisationID: "agency", transport: fixture.transport
        )
        #expect(try await client.exactResult(fixture.result) == fixture.data)
        let request = try #require(await fixture.transport.requests.first)
        let url = try #require(request.url)
        let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(components.percentEncodedPath.contains("/conversations/work%2Fone/results/"))
        #expect(components.queryItems == [
            .init(name: "version", value: "4"), .init(name: "digest", value: fixture.result.digest),
            .init(name: "bytes", value: String(fixture.data.count)),
        ])
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
        #expect(request.value(forHTTPHeaderField: "X-Office-Organisation") == "agency")
        #expect(request.value(forHTTPHeaderField: "Accept-Encoding") == "identity")
    }

    @Test(arguments: [
        "X-Office-File-Revision", "X-Office-File-Digest", "X-Office-Result-Reference", "X-Office-Result-Version",
        "X-Office-Result-Digest", "X-Office-Result-Filename", "Content-Length", "Content-Disposition", "Content-Type",
    ])
    func rejectsAnUnmatchedMetadataHeader(field: String) async throws {
        let fixture = try ResultNetworkFixture(tamperedHeader: field)
        let client = DocumentDownloadClient(
            baseURL: fixture.origin, tokens: ResultTokens(), organisationID: "agency", transport: fixture.transport
        )
        await #expect(throws: DocumentConsumerError.contentChanged) {
            try await client.exactResult(fixture.result)
        }
    }

    @Test func rejectsModifiedContentAndAnotherOrganisation() async throws {
        let altered = try ResultNetworkFixture(alterBytes: true)
        let client = DocumentDownloadClient(
            baseURL: altered.origin, tokens: ResultTokens(), organisationID: "agency", transport: altered.transport
        )
        await #expect(throws: DocumentConsumerError.contentChanged) { try await client.exactResult(altered.result) }

        let foreign = try ResultNetworkFixture(tamperedHeader: "X-Office-Organisation")
        let foreignClient = DocumentDownloadClient(
            baseURL: foreign.origin, tokens: ResultTokens(), organisationID: "agency", transport: foreign.transport
        )
        await #expect(throws: APIClientError.organisationMismatch(expected: "agency", received: "wrong")) {
            try await foreignClient.exactResult(foreign.result)
        }
    }

    @Test func storesExportsUnderAnOriginalLeafAndRemovesThePrivateCopy() async throws {
        let fixture = try ResultNetworkFixture()
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let repository = try fixture.repository(at: directory)
        let exported = try await repository.exportResult(fixture.result)
        #expect(exported.url.lastPathComponent == "Valuation é.pdf")
        #expect(try Data(contentsOf: exported.url) == fixture.data)

        await repository.closeExport(exported)
        #expect(!FileManager.default.fileExists(atPath: exported.url.path))
        #expect(!FileManager.default.fileExists(atPath: exported.url.deletingLastPathComponent().path))
        await repository.purgeDocuments()
        await #expect(throws: CancellationError.self) { try await repository.exportResult(fixture.result) }
        #expect(await fixture.transport.requests.count == 1)
    }

    @Test func rendersOfficeResultsThroughTheExactVersionBoundPreviewOwner() async throws {
        let fixture = try ResultNetworkFixture(
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let repository = try fixture.repository(at: directory)
        let presentation = try await repository.resultPresentation(fixture.result)
        #expect(presentation.filename == "Valuation é.docx")
        #expect(presentation.kind == .renderedPages)
        #expect(presentation.files.count == 1)
        let requests = await fixture.transport.requests
        let body = try #require(requests.first?.httpBody)
        let request = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let json = try #require(request["source"] as? [String: Any])
        #expect(json["owner"] as? String == "workspace-result")
        #expect(json["sessionId"] as? String == fixture.result.conversationID)
        #expect(json["referenceId"] as? String == fixture.result.referenceID)
        #expect(json["artifactVersion"] as? Int == fixture.result.version)
        #expect(json["digest"] as? String == fixture.result.digest)
        #expect(json["bytes"] as? Int == fixture.result.bytes)
        await repository.close(presentation)
        #expect(!FileManager.default.fileExists(atPath: presentation.files[0].path))
    }

    @Test func storesAnExportWithAUnicodeNameEvenWhenTheFileSystemRejectsThatName() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try ProtectedDocumentStore(root: directory)
        let bytes = Data([0x24])
        let original = "Report.a" + String(repeating: "\u{0345}", count: 32)
        let url = try await store.store(
            bytes, filename: original, expectedBytes: bytes.count, expectedDigest: ProtectedDocumentStore.digest(bytes),
            scope: DocumentStorageScope(userID: "user", organisationID: "agency", workspaceID: "work"),
            preservingFilename: true
        )
        #expect([original, "Result"].contains(url.lastPathComponent))
        #expect(try Data(contentsOf: url) == bytes)
        #expect(ProtectedDocumentStore.safeExportFilename("../test.DoCX") == "Result.docx")

        let preview = try await store.store(
            bytes, filename: original, expectedBytes: bytes.count, expectedDigest: ProtectedDocumentStore.digest(bytes),
            scope: DocumentStorageScope(userID: "user", organisationID: "agency", workspaceID: "work")
        )
        #expect(preview.pathExtension.isEmpty)
    }

    @Test func rejectsMismatchedOfficeManifestBeforeDownloadingPages() async throws {
        let fixture = try ResultNetworkFixture(
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            mismatchedManifest: true
        )
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let repository = try fixture.repository(at: directory)
        await #expect(throws: DocumentConsumerError.contentChanged) {
            try await repository.resultPresentation(fixture.result)
        }
        #expect(await fixture.transport.requests.count == 1)
    }

    @Test func rejectsMismatchedWorkspaceManifestBeforeDownloadingPages() async throws {
        let fixture = try ResultNetworkFixture(
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let repository = try fixture.repository(at: directory)
        let file = WorkspaceFile(
            id: UUID(), filename: "Another workspace file.docx", contentType: fixture.result.contentType,
            bytes: fixture.data.count, digest: fixture.result.digest, kind: .generated, version: 4, createdAt: 0
        )

        await #expect(throws: DocumentConsumerError.contentChanged) {
            try await repository.presentation(for: file)
        }
        #expect(await fixture.transport.requests.count == 1)
    }

    @Test func keepsPollingTheOriginalPreviewPastThirtySeconds() async throws {
        let fixture = try ResultNetworkFixture(
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            readyAfterPoll: 61
        )
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let clock = PreviewTestClock()
        let repository = try fixture.repository(at: directory, clock: clock)

        let presentation = try await repository.resultPresentation(fixture.result)

        #expect(presentation.kind == .renderedPages)
        #expect(clock.elapsed >= .seconds(30))
        #expect(await fixture.transport.statusRequests == 61)
    }

    @Test func rejectsAStatusManifestForAnotherPreviewBeforeDownloadingPages() async throws {
        let fixture = try ResultNetworkFixture(
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            readyAfterPoll: 1, polledPreviewID: "another-preview"
        )
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let clock = PreviewTestClock()
        let repository = try fixture.repository(at: directory, clock: clock)

        await #expect(throws: DocumentConsumerError.contentChanged) {
            try await repository.resultPresentation(fixture.result)
        }
        #expect(await fixture.transport.requests.count == 2)
    }

    @Test func previewDeadlineUsesElapsedTimeAndLeavesPollingCancellable() async throws {
        let fixture = try ResultNetworkFixture(
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            readyAfterPoll: .max
        )
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let clock = PreviewTestClock(step: .seconds(181))
        let repository = try fixture.repository(at: directory, clock: clock)

        await #expect(throws: DocumentConsumerError.previewTimedOut) {
            try await repository.resultPresentation(fixture.result)
        }
        #expect(await fixture.transport.requests.count == 1)

        let cancelled = try fixture.repository(
            at: directory,
            now: { ContinuousClock().now },
            sleep: { _ in throw CancellationError() }
        )
        await #expect(throws: CancellationError.self) {
            try await cancelled.resultPresentation(fixture.result)
        }
    }

    @Test func rejectsPreviewPagesFromAnotherManifestWithoutRequestingThem() async throws {
        let fixture = try ResultNetworkFixture()
        let client = DocumentDownloadClient(
            baseURL: fixture.origin, tokens: ResultTokens(), organisationID: "agency", transport: fixture.transport
        )

        await #expect(throws: DocumentConsumerError.unsafeURL) {
            try await client.previewPage(
                path: "/api/mobile/v1/files/previews/another-preview/pages/1",
                previewID: "expected-preview", page: 1
            )
        }
        #expect(await fixture.transport.requests.isEmpty)
    }

    @MainActor
    @Test func rejectsSyntheticRowsAndReleasesLateResultsAfterLeavingTheConversation() async throws {
        let delayed = DelayedResultRepository()
        let model = ConversationResultTransfer(conversationID: "work/one", repository: delayed)
        #expect(model.start(.export, item: .unsupported(sequence: 1, time: nil)) == nil)
        let item = ConversationTimelineItem.result(
            sequence: 2, time: nil, referenceId: UUID().uuidString, filename: "report.pdf",
            contentType: "application/pdf", bytes: 1, digest: ProtectedDocumentStore.digest(Data([1])),
            artifactVersion: 4, createdAt: 0, attribution: nil
        )
        let task = try #require(model.start(.export, item: item))
        await delayed.waitForRequest()
        model.close()
        await delayed.complete()
        await task.value

        #expect(model.destination == nil)
        #expect(!model.isBusy)
        #expect(await delayed.closed)
    }
}

private struct ResultTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "test-token" }
}

private final class PreviewTestClock: @unchecked Sendable {
    private let lock = NSLock()
    private let origin = ContinuousClock().now
    private var instant: ContinuousClock.Instant
    private let step: Duration?

    init(step: Duration? = nil) {
        instant = origin
        self.step = step
    }

    var now: ContinuousClock.Instant { lock.withLock { instant } }
    var elapsed: Duration { lock.withLock { origin.duration(to: instant) } }

    func sleep(_ duration: Duration) async throws {
        try Task.checkCancellation()
        lock.withLock { instant = instant.advanced(by: step ?? duration) }
    }
}

private struct ResultNetworkFixture {
    let origin: URL
    let data = Data("verified bytes".utf8)
    let result: ConversationResultReference
    let transport: ResultTransport

    init(
        contentType: String = "application/pdf", alterBytes: Bool = false,
        tamperedHeader: String? = nil, mismatchedManifest: Bool = false,
        readyAfterPoll: Int = 0, polledPreviewID: String? = nil
    ) throws {
        origin = try #require(URL(string: "https://office.example"))
        let ext = contentType == "application/pdf" ? "pdf" : "docx"
        result = ConversationResultReference(
            conversationID: "work/one", referenceID: UUID().uuidString.lowercased(),
            filename: "reports/Valuation é.\(ext)",
            contentType: contentType, version: 4, digest: ProtectedDocumentStore.digest(data), bytes: data.count
        )
        transport = ResultTransport(
            result: result, bytes: data, alterBytes: alterBytes,
            tamperedHeader: tamperedHeader, mismatchedManifest: mismatchedManifest,
            readyAfterPoll: readyAfterPoll, polledPreviewID: polledPreviewID
        )
    }

    func repository(
        at directory: URL,
        now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock().now },
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) throws -> LiveDocumentRepository {
        let api = APIClient(baseURL: origin, transport: transport)
        return try LiveDocumentRepository(
            api: api, baseURL: origin, tokens: ResultTokens(), userID: "user", organisationID: "agency",
            workspaceID: "work", store: ProtectedDocumentStore(root: directory), downloadTransport: transport,
            previewNow: now, previewSleep: sleep
        )
    }

    func repository(at directory: URL, clock: PreviewTestClock) throws -> LiveDocumentRepository {
        try repository(at: directory, now: { clock.now }, sleep: { duration in try await clock.sleep(duration) })
    }
}

private actor ResultTransport: HTTPTransport {
    let result: ConversationResultReference
    let bytes: Data
    let alterBytes: Bool
    let tamperedHeader: String?
    let mismatchedManifest: Bool
    let readyAfterPoll: Int
    let polledPreviewID: String?
    private(set) var requests: [URLRequest] = []
    private(set) var statusRequests = 0

    init(
        result: ConversationResultReference, bytes: Data, alterBytes: Bool,
        tamperedHeader: String?, mismatchedManifest: Bool, readyAfterPoll: Int,
        polledPreviewID: String?
    ) {
        self.result = result
        self.bytes = bytes
        self.alterBytes = alterBytes
        self.tamperedHeader = tamperedHeader
        self.mismatchedManifest = mismatchedManifest
        self.readyAfterPoll = readyAfterPoll
        self.polledPreviewID = polledPreviewID
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let url = try #require(request.url)
        if request.httpMethod == "POST" {
            let manifest = manifest(previewID: "preview", ready: readyAfterPoll == 0)
            return try (JSONSerialization.data(withJSONObject: manifest), response(url, type: "application/json"))
        }
        if !url.path.contains("/pages/") && url.path.hasPrefix("/api/mobile/v1/files/previews/") {
            statusRequests += 1
            let manifest = manifest(
                previewID: polledPreviewID ?? "preview", ready: statusRequests >= readyAfterPoll
            )
            return try (JSONSerialization.data(withJSONObject: manifest), response(url, type: "application/json"))
        }
        if url.path.hasPrefix("/api/mobile/v1/files/previews/") {
            let png = try #require(Data(base64Encoded:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="
            ))
            return try (png, response(url, type: "image/png"))
        }
        return try (alterBytes ? Data(repeating: 1, count: bytes.count) : bytes, resultResponse(url))
    }

    private func manifest(previewID: String, ready: Bool) -> [String: Any] {
        var manifest: [String: Any] = [
            "previewId": previewID, "status": ready ? "ready" : "preparing",
            "filename": mismatchedManifest ? "another.docx" : result.filename,
            "contentType": result.contentType, "converted": true, "spreadsheetLayout": false,
            "downloadUrl": "/api/mobile/v1/files/previews/\(previewID)",
        ]
        if ready {
            manifest["pageCount"] = 1
            manifest["pages"] = [[
                "page": 1, "width": 1, "height": 1,
                "url": "/api/mobile/v1/files/previews/\(previewID)/pages/1",
            ]]
        }
        return manifest
    }

    private func response(_ url: URL, type: String) throws -> HTTPURLResponse {
        try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: [
            "Content-Type": type, "X-Office-Organisation": "agency",
        ]))
    }

    private func resultResponse(_ url: URL) throws -> HTTPURLResponse {
        let leaf = try #require(result.leafFilename.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
        let full = try #require(result.filename.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
        var headers = [
            "Content-Type": result.contentType, "Content-Length": String(bytes.count),
            "X-Office-Organisation": "agency", "X-Office-File-Revision": String(result.version),
            "X-Office-File-Digest": result.digest, "X-Office-Result-Reference": result.referenceID,
            "X-Office-Result-Version": String(result.version), "X-Office-Result-Digest": result.digest,
            "X-Office-Result-Filename": full, "Content-Disposition": "attachment; filename*=UTF-8''\(leaf)",
        ]
        if let tamperedHeader { headers[tamperedHeader] = "wrong" }
        return try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers))
    }
}

private actor DelayedResultRepository: ConversationResultServing {
    private var request: CheckedContinuation<DocumentExport, Never>?
    private var started: CheckedContinuation<Void, Never>?
    private(set) var closed = false

    func waitForRequest() async {
        if request == nil { await withCheckedContinuation { started = $0 } }
    }

    func complete() {
        request?.resume(returning: DocumentExport(id: UUID(), url: URL(fileURLWithPath: "/unused")))
        request = nil
    }

    func resultPresentation(_: ConversationResultReference) async throws -> DocumentPresentation {
        throw DocumentConsumerError.unsupportedContentType
    }

    func exportResult(_: ConversationResultReference) async throws -> DocumentExport {
        await withCheckedContinuation {
            request = $0
            started?.resume()
            started = nil
        }
    }

    func close(_: DocumentPresentation) async {}
    func closeExport(_: DocumentExport) async { closed = true }
}

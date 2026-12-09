@testable import DSHOffice
import XCTest

private actor PropertyPhotoTransport: HTTPTransport {
    private(set) var request: URLRequest?
    private let contentType: String

    init(contentType: String = "image/png") {
        self.contentType = contentType
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        self.request = request
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
        let data = try XCTUnwrap(Data(base64Encoded: png))
        let response = try XCTUnwrap(HTTPURLResponse(
            url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Type": contentType]
        ))
        return (data, response)
    }
}

private actor RoomPlanUploadTransport: HTTPTransport {
    private(set) var request: URLRequest?
    let responseData: Data

    init(responseData: Data) {
        self.responseData = responseData
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        self.request = request
        let response = try XCTUnwrap(HTTPURLResponse(
            url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Type": "application/json", "X-Office-Organisation": "org-one"]
        ))
        return (responseData, response)
    }
}

private struct PropertyTestTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access-token" }
}

private actor PropertyStub: PropertyServing {
    private(set) var requests: [(String, String?)] = []
    private var slowSearchStarted = false
    private var slowSearchStartWaiter: CheckedContinuation<Void, Never>?
    private var slowSearchGate: CheckedContinuation<Void, Never>?

    func waitUntilSlowSearchStarted() async {
        if slowSearchStarted { return }
        await withCheckedContinuation { slowSearchStartWaiter = $0 }
    }

    func releaseSlowSearch() {
        slowSearchGate?.resume(returning: ())
        slowSearchGate = nil
    }

    func list(query: String, after: String?) async throws -> PropertyPageResult {
        requests.append((query, after))
        if query == "Slow search" {
            slowSearchStarted = true
            slowSearchStartWaiter?.resume(returning: ())
            slowSearchStartWaiter = nil
            await withCheckedContinuation { slowSearchGate = $0 }
        }
        let property = PropertyRecord(
            id: after == nil ? "one" : "two", revision: 1, title: query.isEmpty ? "Home" : query,
            address: "Main Street", category: nil, subtype: nil, bedrooms: nil, bathrooms: nil,
            priceDisplay: nil, marketingType: nil, status: nil, buildingAreaSquareMetres: nil,
            landAreaSquareMetres: nil, primaryImageUrl: nil, sourceUrl: nil, archivedAt: nil,
            archiveBlockedReason: nil
        )
        return PropertyPageResult(properties: [property], next: after == nil ? "next" : nil)
    }

    func detail(id: String) async throws -> PropertyRecord {
        PropertyRecord(
            id: id, revision: 1, title: "Home", address: "Main Street", category: nil,
            subtype: nil, bedrooms: nil, bathrooms: nil, priceDisplay: nil, marketingType: nil,
            status: nil, buildingAreaSquareMetres: nil, landAreaSquareMetres: nil,
            primaryImageUrl: nil, sourceUrl: nil, archivedAt: nil, archiveBlockedReason: nil
        )
    }
}

private actor FailingPropertyPageStub: PropertyServing {
    private(set) var cursors: [String?] = []
    private var shouldFailNextPage = true

    func list(query _: String, after: String?) async throws -> PropertyPageResult {
        cursors.append(after)
        if after == "next", shouldFailNextPage {
            shouldFailNextPage = false
            throw APIClientError.http(status: 503)
        }
        return PropertyPageResult(
            properties: [property(id: after == nil ? "one" : "two")],
            next: after == nil ? "next" : nil
        )
    }

    func detail(id: String) async throws -> PropertyRecord { property(id: id) }

    private func property(id: String) -> PropertyRecord {
        PropertyRecord(
            id: id, revision: 1, title: id, address: "Main Street", category: nil,
            subtype: nil, bedrooms: nil, bathrooms: nil, priceDisplay: nil,
            marketingType: nil, status: nil, buildingAreaSquareMetres: nil,
            landAreaSquareMetres: nil, primaryImageUrl: nil, sourceUrl: nil,
            archivedAt: nil, archiveBlockedReason: nil
        )
    }
}

private actor CancelledPropertyStub: PropertyServing {
    private var started = false
    private var startedWaiter: CheckedContinuation<Void, Never>?
    private var request: CheckedContinuation<Void, Never>?

    func waitUntilStarted() async {
        if started { return }
        await withCheckedContinuation { startedWaiter = $0 }
    }

    func release() {
        request?.resume()
        request = nil
    }

    func list(query _: String, after _: String?) async throws -> PropertyPageResult {
        started = true
        startedWaiter?.resume()
        startedWaiter = nil
        await withCheckedContinuation { request = $0 }
        return PropertyPageResult(properties: [PropertyRecord(
            id: "cancelled", revision: 1, title: "Cancelled", address: "Main Street",
            category: nil, subtype: nil, bedrooms: nil, bathrooms: nil, priceDisplay: nil,
            marketingType: nil, status: nil, buildingAreaSquareMetres: nil,
            landAreaSquareMetres: nil, primaryImageUrl: nil, sourceUrl: nil,
            archivedAt: nil, archiveBlockedReason: nil
        )], next: nil)
    }

    func detail(id _: String) async throws -> PropertyRecord {
        throw PropertyRepositoryError.wrongRecord
    }
}

private actor OverlappingPropertySearchStub: PropertyServing {
    private var requests = 0
    private var firstStarted = false
    private var firstStartedWaiter: CheckedContinuation<Void, Never>?
    private var firstRequest: CheckedContinuation<Void, Never>?

    func waitForFirstRequest() async {
        if firstStarted { return }
        await withCheckedContinuation { firstStartedWaiter = $0 }
    }

    func releaseFirstRequest() {
        firstRequest?.resume()
        firstRequest = nil
    }

    func list(query _: String, after _: String?) async throws -> PropertyPageResult {
        requests += 1
        if requests == 1 {
            firstStarted = true
            firstStartedWaiter?.resume()
            firstStartedWaiter = nil
            await withCheckedContinuation { firstRequest = $0 }
            throw APIClientError.http(status: 503)
        }
        return PropertyPageResult(properties: [PropertyRecord(
            id: "current", revision: 1, title: "Current", address: "Main Street",
            category: nil, subtype: nil, bedrooms: nil, bathrooms: nil, priceDisplay: nil,
            marketingType: nil, status: nil, buildingAreaSquareMetres: nil,
            landAreaSquareMetres: nil, primaryImageUrl: nil, sourceUrl: nil,
            archivedAt: nil, archiveBlockedReason: nil
        )], next: nil)
    }

    func detail(id _: String) async throws -> PropertyRecord {
        throw PropertyRepositoryError.wrongRecord
    }
}

final class PropertiesModelTests: XCTestCase {
    func testCataloguePhotosUseTheCoverAndOrderedActiveMedia() throws {
        let json = """
        {
          "id": "one", "revision": 4,
          "primaryImageUrl": "https://coonan.com/cover.jpg",
          "sourceMedia": [
            {"kind": "photo", "url": "https://coonan.com/garden.jpg", "label": "Photo 2", "roomLabel": "Garden"},
            {"kind": "link", "url": "https://coonan.com/tour", "label": "Virtual tour"},
            {"kind": "photo", "url": "http://coonan.com/front.jpg", "label": "Insecure photo"},
            {"kind": "photo", "url": "https://agent:secret@coonan.com/private.jpg", "label": "Private photo"},
            {"kind": "photo", "url": "https://coonan.com/cover.jpg", "label": "Primary image"}
          ],
          "archivedPhotos": [
            {"kind": "photo", "url": "https://coonan.com/old.jpg", "label": "Archived photo"}
          ]
        }
        """
        let property = try JSONDecoder().decode(PropertyRecord.self, from: Data(json.utf8))

        XCTAssertEqual(property.coverPhotoURL?.absoluteString, "https://coonan.com/cover.jpg")
        XCTAssertEqual(property.photos.map(\.label), ["Garden", "Primary image"])
        XCTAssertEqual(property.photos.map(\.url.lastPathComponent), ["garden.jpg", "cover.jpg"])
        XCTAssertEqual(property.galleryPhotos.map(\.label), ["Primary image", "Garden"])
    }

    func testSummaryWithoutMediaHasNoPhotos() throws {
        let property = try JSONDecoder().decode(
            PropertyRecord.self, from: Data(#"{"id":"one","revision":1}"#.utf8)
        )
        XCTAssertNil(property.coverPhotoURL)
        XCTAssertTrue(property.photos.isEmpty)
        XCTAssertTrue(property.galleryPhotos.isEmpty)
    }

    func testCoverCanBeTheOnlyGalleryPhoto() throws {
        let json = """
        {"id":"one","revision":1,"primaryImageUrl":"https://coonan.com/cover.jpg"}
        """
        let property = try JSONDecoder().decode(PropertyRecord.self, from: Data(json.utf8))

        XCTAssertEqual(property.galleryPhotos.map(\.url.lastPathComponent), ["cover.jpg"])
    }

    @MainActor
    func testPhotoLoadsWithoutCRMHeaders() async throws {
        let transport = PropertyPhotoTransport()
        let loader = PropertyPhotoLoader(transport: transport)
        let url = try XCTUnwrap(URL(string: "https://mediaserver.4pm.ie/123/s/cover.png"))
        let image = try await loader.load(url, maximumPixelSize: 360)
        let request = await transport.request

        XCTAssertEqual(image?.width, 1)
        XCTAssertEqual(request?.url, url)
        XCTAssertNil(request?.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(request?.value(forHTTPHeaderField: "X-Office-Organisation"))
        XCTAssertNil(request?.value(forHTTPHeaderField: "Cookie"))
    }

    @MainActor
    func testPhotoLoaderIgnoresNonImageResponses() async throws {
        let loader = PropertyPhotoLoader(transport: PropertyPhotoTransport(contentType: "text/html"))
        let url = try XCTUnwrap(URL(string: "https://coonan.com/photo.png"))
        let image = try await loader.load(url, maximumPixelSize: 360)

        XCTAssertNil(image)
    }

    @MainActor
    func testSearchAndPaginationPreserveDistinctRecords() async {
        let model = PropertiesModel(repository: PropertyStub())
        model.query = "Coach House"
        XCTAssertFalse(model.hasLoadedProperties)
        await model.load()
        await model.load(reset: false)

        XCTAssertEqual(model.properties.map(\.id), ["one", "two"])
        XCTAssertEqual(model.displayedProperties.map(\.id), ["one", "two"])
        XCTAssertNil(model.nextCursor)
    }

    @MainActor
    func testChangedQueryHidesStaleRowsAndPaginationUntilSearchCompletes() async {
        let model = PropertiesModel(repository: PropertyStub())
        await model.load()
        XCTAssertEqual(model.displayedProperties.map(\.title), ["Home"])
        XCTAssertEqual(model.nextCursor, "next")

        model.query = "Coach House"

        XCTAssertTrue(model.showsSearchProgress)
        XCTAssertTrue(model.displayedProperties.isEmpty)
        XCTAssertNil(model.nextCursor)

        await model.load()

        XCTAssertFalse(model.showsSearchProgress)
        XCTAssertEqual(model.displayedProperties.map(\.title), ["Coach House"])
        XCTAssertEqual(model.nextCursor, "next")
    }

    @MainActor
    func testClearingSearchRestoresCatalogueAndRejectsLateSearchResponse() async {
        let repository = PropertyStub()
        let model = PropertiesModel(repository: repository)
        model.query = "Slow search"
        let slowSearch = Task { await model.load() }
        await repository.waitUntilSlowSearchStarted()

        model.query = ""
        await model.load()
        await repository.releaseSlowSearch()
        await slowSearch.value

        XCTAssertEqual(model.properties.map(\.title), ["Home"])
        XCTAssertEqual(model.nextCursor, "next")
        let requests = await repository.requests
        XCTAssertTrue(requests.contains { $0.0 == "Slow search" && $0.1 == nil })
        XCTAssertTrue(requests.contains { $0.0.isEmpty && $0.1 == nil })
    }

    @MainActor
    func testPaginationRetryRetainsRowsAndRetriesTheFailedCursor() async {
        let repository = FailingPropertyPageStub()
        let model = PropertiesModel(repository: repository)
        await model.load()

        await model.load(reset: false)
        XCTAssertEqual(model.properties.map(\.id), ["one"])
        XCTAssertTrue(model.failedLoadingMore)
        XCTAssertNotNil(model.failure)

        await model.retryLoad()

        XCTAssertEqual(model.properties.map(\.id), ["one", "two"])
        XCTAssertFalse(model.failedLoadingMore)
        XCTAssertNil(model.failure)
        let cursors = await repository.cursors
        XCTAssertEqual(cursors.count, 3)
        XCTAssertNil(cursors[0])
        XCTAssertEqual(cursors[1], "next")
        XCTAssertEqual(cursors[2], "next")
    }

    @MainActor
    func testCancelledRequestDoesNotBecomeAVisibleFailure() async {
        let repository = CancelledPropertyStub()
        let model = PropertiesModel(repository: repository)
        let request = Task { await model.load() }
        await repository.waitUntilStarted()

        request.cancel()
        await repository.release()
        await request.value

        XCTAssertNil(model.failure)
        XCTAssertTrue(model.properties.isEmpty)
        XCTAssertFalse(model.isLoading)
    }

    @MainActor
    func testOlderSameQueryFailureCannotReplaceANewerSuccess() async {
        let repository = OverlappingPropertySearchStub()
        let model = PropertiesModel(repository: repository)
        model.query = "plan"
        let stale = Task { await model.load() }
        await repository.waitForFirstRequest()

        await model.load()
        await repository.releaseFirstRequest()
        await stale.value

        XCTAssertEqual(model.properties.map(\.id), ["current"])
        XCTAssertNil(model.failure)
        XCTAssertFalse(model.isLoading)
    }

    func testRoomScanDraftBindsIndicativeEvidenceToExactCRMRevision() {
        let summary = PropertyRoomScanSummary(
            floorWidthMetres: 3.42, floorLengthMetres: 5.18, wallCount: 4,
            doorCount: 1, windowCount: 2, openingCount: 1, objectCount: 6
        )
        let property = PropertyRecord(
            id: "crm-property-12", revision: 9, title: "12 Main Street", address: "12 Main Street",
            category: nil, subtype: nil, bedrooms: nil, bathrooms: nil, priceDisplay: nil,
            marketingType: nil, status: nil, buildingAreaSquareMetres: nil, landAreaSquareMetres: nil,
            primaryImageUrl: nil, sourceUrl: nil, archivedAt: nil, archiveBlockedReason: nil
        )

        let draft = summary.draftEvidence(property: property, roomName: "Kitchen")

        XCTAssertTrue(draft.contains("CRM property ID: crm-property-12"))
        XCTAssertTrue(draft.contains("CRM source revision: 9"))
        XCTAssertTrue(draft.contains("Room: Kitchen"))
        XCTAssertTrue(draft.contains("4 walls, 1 doors, 2 windows, 1 openings"))
        XCTAssertTrue(draft.contains("indicative"))
        XCTAssertTrue(draft.contains("verify dimensions"))
    }

    func testRoomScanDraftDoesNotClaimUnavailableFloorDimensions() {
        let summary = PropertyRoomScanSummary(
            floorWidthMetres: nil, floorLengthMetres: nil, wallCount: 3,
            doorCount: 0, windowCount: 0, openingCount: 1, objectCount: 0
        )
        let property = PropertyRecord(
            id: "crm-property-13", revision: 2, title: "13 Main Street", address: "13 Main Street",
            category: nil, subtype: nil, bedrooms: nil, bathrooms: nil, priceDisplay: nil,
            marketingType: nil, status: nil, buildingAreaSquareMetres: nil, landAreaSquareMetres: nil,
            primaryImageUrl: nil, sourceUrl: nil, archivedAt: nil, archiveBlockedReason: nil
        )

        let draft = summary.draftEvidence(property: property, roomName: "")

        XCTAssertNil(summary.dimensions)
        XCTAssertFalse(draft.contains("Indicative bounding dimensions"))
        XCTAssertTrue(draft.contains("Room: Scanned room"))
    }

    func testRoomScanRecoveryFilenameLabelIsBoundedAndFilesystemSafe() {
        XCTAssertEqual(RoomPlanExportPayload.safeLabel("  Cónán / Main: House  "), "Conan-Main-House")
        XCTAssertEqual(RoomPlanExportPayload.safeLabel("///"), "Property")
        let bounded = RoomPlanExportPayload.safeLabel(String(repeating: "Long property ", count: 20))
        XCTAssertLessThanOrEqual(bounded.utf8.count, 48)
        XCTAssertFalse(bounded.hasSuffix("-"))
        XCTAssertNil(bounded.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:")))
    }

    func testRoomScanRejectsZeroAndNonfiniteDimensionExtents() {
        let zero = PropertyRoomScanSummary(
            floorWidthMetres: 0, floorLengthMetres: 4, wallCount: 1,
            doorCount: 0, windowCount: 0, openingCount: 0, objectCount: 0
        )
        let nonfinite = PropertyRoomScanSummary(
            floorWidthMetres: .nan, floorLengthMetres: 4, wallCount: 1,
            doorCount: 0, windowCount: 0, openingCount: 0, objectCount: 0
        )

        XCTAssertNil(zero.dimensions)
        XCTAssertNil(nonfinite.dimensions)
    }

    func testRoomScanUsesTheTwoLargestFinitePositiveExtentsWithoutAssumingFloorAxes() throws {
        let xyPlane = try XCTUnwrap(PropertyRoomScanSummary.boundingDimensions(SIMD3(3.2, 4.8, 0)))
        XCTAssertEqual(xyPlane.width, 3.2, accuracy: 0.001)
        XCTAssertEqual(xyPlane.length, 4.8, accuracy: 0.001)

        let xzPlane = try XCTUnwrap(PropertyRoomScanSummary.boundingDimensions(SIMD3(5.1, .nan, 2.7)))
        XCTAssertEqual(xzPlane.width, 2.7, accuracy: 0.001)
        XCTAssertEqual(xzPlane.length, 5.1, accuracy: 0.001)
        XCTAssertNil(PropertyRoomScanSummary.boundingDimensions(SIMD3(4, 0, -.infinity)))
    }

    func testRoomPlanUploadSendsExactIdentityToThePrivateWorkspaceOwner() async throws {
        let bytes = Data("usdz evidence".utf8)
        let digest = ProtectedDocumentStore.digest(bytes)
        let filename = "RoomPlan-11111111-1111-4111-8111-111111111111.usdz"
        let response = try JSONSerialization.data(withJSONObject: ["file": [
            "id": "22222222-2222-4222-8222-222222222222", "filename": filename,
            "contentType": "model/vnd.usdz+zip", "bytes": bytes.count, "digest": digest,
            "kind": "source", "version": 7, "createdAt": 1_800_000,
        ]])
        let transport = RoomPlanUploadTransport(responseData: response)
        let origin = try XCTUnwrap(URL(string: "https://reagent.example.com"))
        let repository = LivePropertyRepository(
            api: APIClient(baseURL: origin, transport: transport),
            tokens: PropertyTestTokens(),
            organisationId: "org-one",
            workspaceId: "workspace-one",
            baseURL: origin,
            uploadTransport: transport
        )

        let receipt = try await repository.uploadRoomPlanEvidence(bytes, filename: filename, digest: digest)

        XCTAssertEqual(receipt.id, "22222222-2222-4222-8222-222222222222")
        let capturedRequest = await transport.request
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertEqual(request.url?.path, "/api/mobile/v1/files/roomplan")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.httpBody, bytes)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "model/vnd.usdz+zip")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Filename"), filename)
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-File-Bytes"), String(bytes.count))
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-File-Digest"), digest)
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Organisation"), "org-one")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Workspace"), "workspace-one")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-token")
    }

    func testRoomPlanUploadRejectsInvalidPrivateFileIdentity() async throws {
        let bytes = Data("usdz evidence".utf8)
        let digest = ProtectedDocumentStore.digest(bytes)
        let filename = "RoomPlan-11111111-1111-4111-8111-111111111111.usdz"
        let invalidIdentities: [(id: String, version: Int)] = [
            ("not-a-file-id", 7),
            ("22222222-2222-4222-8222-222222222222", 0),
        ]
        for identity in invalidIdentities {
            let response = try JSONSerialization.data(withJSONObject: ["file": [
                "id": identity.id, "filename": filename,
                "contentType": "model/vnd.usdz+zip", "bytes": bytes.count, "digest": digest,
                "kind": "source", "version": identity.version, "createdAt": 1_800_000,
            ]])
            let transport = RoomPlanUploadTransport(responseData: response)
            let origin = try XCTUnwrap(URL(string: "https://reagent.example.com"))
            let repository = LivePropertyRepository(
                api: APIClient(baseURL: origin, transport: transport),
                tokens: PropertyTestTokens(), organisationId: "org-one", workspaceId: "workspace-one",
                baseURL: origin, uploadTransport: transport
            )

            await XCTAssertThrowsErrorAsync {
                _ = try await repository.uploadRoomPlanEvidence(bytes, filename: filename, digest: digest)
            } verify: { error in XCTAssertEqual(error as? APIClientError, .invalidResponseBody) }
        }
    }
}

final class InspectionPhotoStoreTests: XCTestCase {
    private typealias ScopeIds = (userId: String, organisationId: String, workspaceId: String)

    private func scopeIds() -> ScopeIds {
        let suffix = UUID().uuidString
        return ("user-\(suffix)", "org-\(suffix)", "workspace-\(suffix)")
    }

    private func store(for ids: ScopeIds) -> InspectionPhotoStore {
        InspectionPhotoStore(
            userId: ids.userId, organisationId: ids.organisationId, workspaceId: ids.workspaceId
        )
    }

    private func scopeDirectoryName(_ ids: ScopeIds) -> String {
        let scope = [ids.userId, ids.organisationId, ids.workspaceId].joined(separator: "\u{0}")
        return ProtectedDocumentStore.digest(Data(scope.utf8))
    }

    func testPurgeRemovesPendingPhotosForTheScope() async throws {
        let ids = scopeIds()
        let store = store(for: ids)
        try await store.save(Data(repeating: 7, count: 128), caseId: "case-one", revision: 1)
        let pendingBeforePurge = try await store.pending(caseId: "case-one", revision: 1)
        XCTAssertNotNil(pendingBeforePurge)

        try await store.purge()

        let pendingAfterPurge = try await store.pending(caseId: "case-one", revision: 1)
        XCTAssertNil(pendingAfterPurge)
    }

    func testPurgeScopeRetainsOtherScopes() async throws {
        let first = scopeIds()
        let secondIds: ScopeIds = (first.userId, "org-other-\(UUID().uuidString)", first.workspaceId)
        let firstStore = store(for: first)
        let secondStore = store(for: secondIds)
        try await firstStore.save(Data(repeating: 7, count: 128), caseId: "case-one", revision: 1)
        try await secondStore.save(Data(repeating: 9, count: 128), caseId: "case-one", revision: 1)

        try InspectionPhotoStore.purgeScope(
            userId: first.userId, organisationId: first.organisationId, workspaceId: first.workspaceId
        )

        let firstPending = try await firstStore.pending(caseId: "case-one", revision: 1)
        XCTAssertNil(firstPending)
        let secondPending = try await secondStore.pending(caseId: "case-one", revision: 1)
        XCTAssertEqual(secondPending, Data(repeating: 9, count: 128))
    }

    func testPendingReadsLegacyCacheDirectory() async throws {
        let ids = scopeIds()
        let store = store(for: ids)
        let payload = Data(repeating: 3, count: 96)
        try await store.save(payload, caseId: "case-legacy", revision: 2)
        let name = scopeDirectoryName(ids)
        let current = URL.applicationSupportDirectory
            .appending(path: "inspection-photo-drafts").appending(path: name)
        let legacy = URL.cachesDirectory
            .appending(path: "inspection-photo-drafts").appending(path: name)
        let fileName = ProtectedDocumentStore.digest(Data("case-legacy:2".utf8)) + ".jpg"
        try FileManager.default.createDirectory(at: legacy, withIntermediateDirectories: true)
        try FileManager.default.moveItem(
            at: current.appending(path: fileName), to: legacy.appending(path: fileName)
        )

        let legacyPending = try await store.pending(caseId: "case-legacy", revision: 2)
        XCTAssertEqual(legacyPending, payload)

        try await store.purge()
        let purgedPending = try await store.pending(caseId: "case-legacy", revision: 2)
        XCTAssertNil(purgedPending)
    }
}

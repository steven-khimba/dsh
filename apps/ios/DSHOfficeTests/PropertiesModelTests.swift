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

private actor PropertyStub: PropertyServing {
    private(set) var requests: [(String, String?)] = []

    func list(query: String, after: String?) async throws -> PropertyPageResult {
        requests.append((query, after))
        if query == "Slow search" { try await Task.sleep(for: .milliseconds(100)) }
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
        try? await Task.sleep(for: .milliseconds(10))

        model.query = ""
        await model.load()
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
}

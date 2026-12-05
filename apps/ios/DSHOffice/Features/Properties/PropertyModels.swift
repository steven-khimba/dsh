import Foundation
import Observation

struct CRMOperationEnvelope<Result: Decodable & Sendable>: Decodable {
    let result: Result
}

struct PropertyPhoto: Equatable, Identifiable {
    let url: URL
    let label: String

    var id: URL { url }

    static func secureURL(_ value: String?) -> URL? {
        guard let value, let url = URL(string: value), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
        return url
    }
}

private struct PropertySourceMedia: Decodable {
    let url: String
    let kind: String
    let label: String
    let roomLabel: String?

    var photo: PropertyPhoto? {
        guard kind == "photo", let url = PropertyPhoto.secureURL(url) else { return nil }
        let room = roomLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return PropertyPhoto(url: url, label: room.isEmpty ? label : room)
    }
}

struct PropertyRecord: Decodable, Equatable, Identifiable {
    let id: String
    let revision: Int
    let title: String
    let address: String
    let category: String?
    let subtype: String?
    let bedrooms: Int?
    let bathrooms: Int?
    let priceDisplay: String?
    let marketingType: String?
    let status: String?
    let buildingAreaSquareMetres: Double?
    let landAreaSquareMetres: Double?
    let primaryImageUrl: String?
    let photos: [PropertyPhoto]
    let sourceUrl: String?
    let archivedAt: String?
    let archiveBlockedReason: String?

    var coverPhotoURL: URL? { PropertyPhoto.secureURL(primaryImageUrl) }

    var galleryPhotos: [PropertyPhoto] {
        guard let coverPhotoURL else { return photos }
        let cover = photos.first { $0.url == coverPhotoURL }
            ?? PropertyPhoto(url: coverPhotoURL, label: "Cover photo")
        return [cover] + photos.filter { $0.url != coverPhotoURL }
    }

    private enum CodingKeys: String, CodingKey {
        case id, revision, title, address, category, subtype, bedrooms, bathrooms
        case priceDisplay, marketingType, status, buildingAreaSquareMetres, landAreaSquareMetres
        case primaryImageUrl, sourceMedia, sourceUrl, archivedAt, archiveBlockedReason
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        revision = try values.decode(Int.self, forKey: .revision)
        address = try values.decodeIfPresent(String.self, forKey: .address) ?? ""
        title = try values
            .decodeIfPresent(String.self, forKey: .title) ?? (address.isEmpty ? "Untitled property" : address)
        category = try values.decodeIfPresent(String.self, forKey: .category)
        subtype = try values.decodeIfPresent(String.self, forKey: .subtype)
        bedrooms = try values.decodeIfPresent(Int.self, forKey: .bedrooms)
        bathrooms = try values.decodeIfPresent(Int.self, forKey: .bathrooms)
        priceDisplay = try values.decodeIfPresent(String.self, forKey: .priceDisplay)
        marketingType = try values.decodeIfPresent(String.self, forKey: .marketingType)
        status = try values.decodeIfPresent(String.self, forKey: .status)
        buildingAreaSquareMetres = try values.decodeIfPresent(Double.self, forKey: .buildingAreaSquareMetres)
        landAreaSquareMetres = try values.decodeIfPresent(Double.self, forKey: .landAreaSquareMetres)
        primaryImageUrl = try values.decodeIfPresent(String.self, forKey: .primaryImageUrl)
        let media = try values.decodeIfPresent([PropertySourceMedia].self, forKey: .sourceMedia) ?? []
        var seen = Set<URL>()
        photos = media.compactMap(\.photo).filter { seen.insert($0.url).inserted }
        sourceUrl = try values.decodeIfPresent(String.self, forKey: .sourceUrl)
        archivedAt = try values.decodeIfPresent(String.self, forKey: .archivedAt)
        archiveBlockedReason = try values.decodeIfPresent(String.self, forKey: .archiveBlockedReason)
    }

    init(
        id: String, revision: Int, title: String, address: String, category: String?,
        subtype: String?, bedrooms: Int?, bathrooms: Int?, priceDisplay: String?,
        marketingType: String?, status: String?, buildingAreaSquareMetres: Double?,
        landAreaSquareMetres: Double?, primaryImageUrl: String?, sourceUrl: String?,
        archivedAt: String?, archiveBlockedReason: String?, photos: [PropertyPhoto] = []
    ) {
        self.id = id
        self.revision = revision
        self.title = title
        self.address = address
        self.category = category
        self.subtype = subtype
        self.bedrooms = bedrooms
        self.bathrooms = bathrooms
        self.priceDisplay = priceDisplay
        self.marketingType = marketingType
        self.status = status
        self.buildingAreaSquareMetres = buildingAreaSquareMetres
        self.landAreaSquareMetres = landAreaSquareMetres
        self.primaryImageUrl = primaryImageUrl
        self.photos = photos
        self.sourceUrl = sourceUrl
        self.archivedAt = archivedAt
        self.archiveBlockedReason = archiveBlockedReason
    }
}

struct PropertyPageResult: Decodable, Equatable {
    let properties: [PropertyRecord]
    let next: String?
}

private struct PropertyListInput: Encodable {
    let query: String?
    let archivedOnly: Bool?
    let after: String?
    let limit: Int
}

private struct PropertyGetInput: Encodable {
    let id: String
    let includeArchivedPhotos = true
    let includeEditor = true
}

private struct PropertyDetailResult: Decodable {
    let property: PropertyRecord
}

protocol PropertyServing: Sendable {
    func list(query: String, after: String?) async throws -> PropertyPageResult
    func detail(id: String) async throws -> PropertyRecord
}

actor LivePropertyRepository: PropertyServing {
    let api: APIClient
    let tokens: any AccessTokenProviding
    let organisationId: String
    let inspectionPhotoStore: InspectionPhotoStore?
    private let workspaceId: String
    private let baseURL: URL
    private let uploadTransport: any HTTPTransport

    init(
        api: APIClient,
        tokens: any AccessTokenProviding,
        organisationId: String,
        workspaceId: String,
        baseURL: URL,
        uploadTransport: any HTTPTransport = URLSessionHTTPTransport(),
        inspectionPhotoStore: InspectionPhotoStore? = nil
    ) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
        self.workspaceId = workspaceId
        self.baseURL = baseURL
        self.uploadTransport = uploadTransport
        self.inspectionPhotoStore = inspectionPhotoStore
    }

    func list(query: String, after: String?) async throws -> PropertyPageResult {
        let token = try await tokens.validAccessToken()
        let envelope: CRMOperationEnvelope<PropertyPageResult> = try await api.post(
            path: "/api/mobile/v1/crm/operations/property.catalogue.list",
            body: CRMOperationRequest(input: PropertyListInput(
                query: query.isEmpty ? nil : query,
                archivedOnly: nil,
                after: after,
                limit: 24
            )),
            authentication: .bearer(token),
            organisationId: organisationId
        )
        return envelope.result
    }

    func detail(id: String) async throws -> PropertyRecord {
        let token = try await tokens.validAccessToken()
        let envelope: CRMOperationEnvelope<PropertyDetailResult> = try await api.post(
            path: "/api/mobile/v1/crm/operations/property.catalogue.get",
            body: CRMOperationRequest(input: PropertyGetInput(id: id)),
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard envelope.result.property.id == id else { throw PropertyRepositoryError.wrongRecord }
        return envelope.result.property
    }
}

extension LivePropertyRepository: RoomPlanEvidenceUploading {
    func uploadRoomPlanEvidence(
        _ data: Data,
        filename: String,
        digest: String
    ) async throws -> PrivateRoomPlanEvidence {
        guard !data.isEmpty, data.count <= RoomPlanExportPayload.maximumBytes,
              ProtectedDocumentStore.digest(data) == digest,
              let encodedFilename = filename.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else {
            throw PropertyRepositoryError.invalidRoomPlanEvidence
        }
        let token = try await tokens.validAccessToken()
        var request = URLRequest(url: baseURL.appending(path: "api/mobile/v1/files/roomplan"))
        request.httpMethod = "POST"
        request.httpBody = data
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("model/vnd.usdz+zip", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(organisationId, forHTTPHeaderField: "X-Office-Organisation")
        request.setValue(workspaceId, forHTTPHeaderField: "X-Office-Workspace")
        request.setValue(encodedFilename, forHTTPHeaderField: "X-Filename")
        request.setValue(String(data.count), forHTTPHeaderField: "X-File-Bytes")
        request.setValue(digest, forHTTPHeaderField: "X-File-Digest")
        let (responseData, response) = try await uploadTransport.data(for: request, maximumBytes: 32 * 1024)
        guard response.url?.scheme == request.url?.scheme,
              response.url?.host == request.url?.host,
              response.url?.port == request.url?.port else { throw APIClientError.unexpectedResponseOrigin }
        guard response.statusCode == 200 else { throw APIClientError.http(status: response.statusCode) }
        guard response.value(forHTTPHeaderField: "X-Office-Organisation") == organisationId else {
            throw APIClientError.organisationResponseMissing
        }
        let file = try JSONDecoder().decode(RoomPlanEvidenceEnvelope.self, from: responseData).file
        guard file.filename == filename, file.contentType == "model/vnd.usdz+zip",
              file.bytes == data.count, file.digest == digest, file.kind == "source",
              UUID(uuidString: file.id) != nil, file.version > 0 else {
            throw APIClientError.invalidResponseBody
        }
        return file
    }
}

private struct RoomPlanEvidenceEnvelope: Decodable, Sendable {
    let file: PrivateRoomPlanEvidence
}

struct CRMOperationRequest<Input: Encodable & Sendable>: Encodable {
    let input: Input
}

enum PropertyRepositoryError: Error { case wrongRecord, invalidRoomPlanEvidence }

@MainActor
@Observable
final class PropertiesModel {
    let repository: any PropertyServing
    var query = "" {
        didSet {
            guard normalizedQuery != oldValue.trimmingCharacters(in: .whitespacesAndNewlines) else { return }
            loadGeneration += 1
            isLoading = false
            failure = nil
            failedLoadingMore = false
            pageCursor = nil
        }
    }
    private(set) var properties: [PropertyRecord] = []
    private(set) var isLoading = false
    private(set) var failure: String?
    private(set) var failedLoadingMore = false
    private var loaded = false
    private var loadGeneration = 0
    private var pageQuery = ""
    private var pageCursor: String?

    init(repository: any PropertyServing) {
        self.repository = repository
    }

    var nextCursor: String? { normalizedQuery == pageQuery ? pageCursor : nil }
    var roomPlanUploader: (any RoomPlanEvidenceUploading)? { repository as? any RoomPlanEvidenceUploading }
    var displayedProperties: [PropertyRecord] { isSearchPending ? [] : properties }
    var hasLoadedProperties: Bool { loaded }
    var shouldDebounceSearch: Bool { loaded || !normalizedQuery.isEmpty }
    var isSearchPending: Bool { normalizedQuery != pageQuery }
    var showsSearchProgress: Bool { isSearchPending && failure == nil }

    func load(reset: Bool = true) async {
        guard reset || (!isLoading && nextCursor != nil) else { return }
        if reset {
            loadGeneration += 1
            pageCursor = nil
        }
        let generation = loadGeneration
        let requestedQuery = normalizedQuery
        let requestedCursor = reset ? nil : nextCursor
        isLoading = true
        failure = nil
        failedLoadingMore = false
        defer {
            if generation == loadGeneration { isLoading = false }
        }
        do {
            let page = try await repository.list(query: requestedQuery, after: requestedCursor)
            guard generation == loadGeneration, normalizedQuery == requestedQuery, !Task.isCancelled else { return }
            if reset {
                properties = page.properties
            } else {
                let existing = Set(properties.map(\.id))
                properties.append(contentsOf: page.properties.filter { !existing.contains($0.id) })
            }
            pageQuery = requestedQuery
            pageCursor = page.next
            loaded = true
        } catch {
            if Task.isCancelled || error is CancellationError { return }
            guard generation == loadGeneration, normalizedQuery == requestedQuery else { return }
            failedLoadingMore = !reset
            failure = featureErrorMessage(error, fallback: "Properties could not be loaded.")
        }
    }

    func retryLoad() async {
        await load(reset: !failedLoadingMore)
    }

    private var normalizedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var showsEmptyState: Bool {
        loaded && !isSearchPending && properties.isEmpty && !isLoading && failure == nil
    }
}

@MainActor
@Observable
final class PropertyDetailModel {
    private let repository: any PropertyServing
    let id: String
    private(set) var property: PropertyRecord?
    private(set) var isLoading = false
    private(set) var failure: String?

    init(id: String, repository: any PropertyServing) {
        self.id = id
        self.repository = repository
    }

    func load() async {
        isLoading = true
        failure = nil
        defer { isLoading = false }
        do { property = try await repository.detail(id: id) }
        catch { failure = featureErrorMessage(error, fallback: "Property details could not be loaded.") }
    }
}

func featureErrorMessage(_ error: Error, fallback: String) -> String {
    if let apiError = error as? APIClientError, case let .server(_, envelope) = apiError {
        return envelope.message
    }
    return fallback
}

#if DEBUG
    actor FixturePropertyRepository: PropertyServing {
        private let records = [
            PropertyRecord(
                id: "property-1", revision: 3, title: "Coach House Yard",
                address: "Coach House Yard, Celbridge, Co. Kildare", category: "residential",
                subtype: "house", bedrooms: 4, bathrooms: 3, priceDisplay: "€725,000",
                marketingType: "sale", status: "for_sale", buildingAreaSquareMetres: 182,
                landAreaSquareMetres: nil, primaryImageUrl: nil, sourceUrl: "https://example.test/listing",
                archivedAt: nil, archiveBlockedReason: nil, photos: [
                    "Front", "Kitchen", "Garden",
                ].compactMap { label in
                    PropertyPhoto.secureURL("https://example.test/\(label.lowercased()).jpg")
                        .map { PropertyPhoto(url: $0, label: label) }
                }
            ),
        ]

        func list(query: String, after _: String?) async throws -> PropertyPageResult {
            PropertyPageResult(
                properties: records.filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) },
                next: nil
            )
        }

        func detail(id: String) async throws -> PropertyRecord {
            guard let record = records.first(where: { $0.id == id }) else { throw PropertyRepositoryError.wrongRecord }
            return record
        }
    }
#endif

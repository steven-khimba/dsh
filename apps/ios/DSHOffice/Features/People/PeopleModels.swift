import Foundation
import Observation

enum PartyKind: String, Codable {
    case person
    case organisation
    case partyGroup = "party_group"
}

struct ContactPoint: Decodable, Equatable {
    let value: String
    let label: String?
    let preferred: Bool

    private enum CodingKeys: String, CodingKey { case value, label, preferred }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        value = try values.decodeIfPresent(String.self, forKey: .value) ?? ""
        label = try values.decodeIfPresent(String.self, forKey: .label)
        preferred = try values.decodeIfPresent(Bool.self, forKey: .preferred) ?? false
    }

    init(value: String, label: String?, preferred: Bool) {
        self.value = value
        self.label = label
        self.preferred = preferred
    }
}

struct PostalAddress: Decodable, Equatable {
    let lines: [String]
    let localityOrTownland: String?
    let townOrCity: String?
    let countyOrRegion: String?
    let postalCode: String?
    let countryCode: String

    private enum CodingKeys: String, CodingKey {
        case lines, localityOrTownland, townOrCity, countyOrRegion, postalCode, countryCode
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        lines = try values.decodeIfPresent([String].self, forKey: .lines) ?? []
        localityOrTownland = try values.decodeIfPresent(String.self, forKey: .localityOrTownland)
        townOrCity = try values.decodeIfPresent(String.self, forKey: .townOrCity)
        countyOrRegion = try values.decodeIfPresent(String.self, forKey: .countyOrRegion)
        postalCode = try values.decodeIfPresent(String.self, forKey: .postalCode)
        countryCode = try values.decodeIfPresent(String.self, forKey: .countryCode) ?? "IE"
    }
}

struct PeopleRecordData: Decodable, Equatable {
    let displayName: String?
    let givenName: String?
    let familyName: String?
    let assignedStaffId: String?
    let preferredChannel: String?
    let emails: [ContactPoint]?
    let telephones: [ContactPoint]?
    let addresses: [PostalAddress]?
    let source: String?
    let legalName: String?
    let tradingName: String?
    let entityType: String?
    let registrationJurisdiction: String?
    let registrationNumber: String?
    let name: String?
    let purpose: String?
}

struct PartyRecord: Decodable, Equatable, Identifiable {
    let id: String
    let kind: PartyKind
    let revision: Int
    let archivedAt: String?
    let data: PeopleRecordData
    let legacyName: String?

    private enum CodingKeys: String, CodingKey {
        case id, kind, revision, archivedAt, data
        case legacyName = "name"
    }

    var name: String {
        let candidates: [String?] = switch kind {
        case .person: [data.displayName, legacyName]
        case .organisation: [data.tradingName, data.legalName, legacyName]
        case .partyGroup: [data.name, legacyName]
        }
        return candidates.lazy.compactMap { $0 }.first { !$0.isEmpty } ?? "Unnamed record"
    }
}

struct LinkedParty: Decodable, Equatable, Identifiable {
    let id: String
    let kind: String
    let name: String
    let archivedAt: String?
}

struct PartyDetailResult: Decodable, Equatable {
    let record: PartyRecord
    let linkedParties: [LinkedParty]
    let archiveBlockedReason: String?
}

struct PeopleDirectoryResult: Decodable, Equatable {
    let records: [PartyRecord]
    let nextCursor: String?
}

struct StaffMember: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    let email: String?
    let phone: String?
    let roles: [String]

    private enum CodingKeys: String, CodingKey { case id, name, email, phone, roles }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decodeIfPresent(String.self, forKey: .id) ?? ""
        name = try values.decodeIfPresent(String.self, forKey: .name) ?? id
        email = try values.decodeIfPresent(String.self, forKey: .email)
        phone = try values.decodeIfPresent(String.self, forKey: .phone)
        roles = try values.decodeIfPresent([String].self, forKey: .roles) ?? []
    }

    init(id: String, name: String, email: String?, phone: String?, roles: [String]) {
        self.id = id
        self.name = name
        self.email = email
        self.phone = phone
        self.roles = roles
    }
}

private struct PeopleDirectoryInput: Encodable {
    let kind: PartyKind?
    let query: String?
    let archivedOnly: Bool?
    let after: String?
    let limit: Int
}

private struct PartyDetailInput: Encodable { let id: String }
private struct StaffResponse: Decodable { let staff: [StaffMember] }

protocol PeopleServing: Sendable {
    func list(kind: PartyKind, query: String, after: String?) async throws -> PeopleDirectoryResult
    func detail(id: String) async throws -> PartyDetailResult
    func staff() async throws -> [StaffMember]
}

actor LivePeopleRepository: PeopleServing {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationId: String

    init(api: APIClient, tokens: any AccessTokenProviding, organisationId: String) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
    }

    func list(kind: PartyKind, query: String, after: String?) async throws -> PeopleDirectoryResult {
        let token = try await tokens.validAccessToken()
        let operation = kind == .person ? "person.directory.list" : "party.directory.list"
        let envelope: CRMOperationEnvelope<PeopleDirectoryResult> = try await api.post(
            path: "/api/mobile/v1/crm/operations/\(operation)",
            body: CRMOperationRequest(input: PeopleDirectoryInput(
                kind: kind == .person ? nil : kind,
                query: query.isEmpty ? nil : query,
                archivedOnly: nil,
                after: after,
                limit: 24
            )),
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard envelope.result.records.allSatisfy({ $0.kind == kind }) else {
            throw PeopleRepositoryError.wrongKind
        }
        return envelope.result
    }

    func detail(id: String) async throws -> PartyDetailResult {
        let token = try await tokens.validAccessToken()
        let envelope: CRMOperationEnvelope<PartyDetailResult> = try await api.post(
            path: "/api/mobile/v1/crm/operations/party.detail.get",
            body: CRMOperationRequest(input: PartyDetailInput(id: id)),
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard envelope.result.record.id == id else { throw PeopleRepositoryError.wrongRecord }
        return envelope.result
    }

    func staff() async throws -> [StaffMember] {
        let token = try await tokens.validAccessToken()
        let response: StaffResponse = try await api.get(
            path: "/api/mobile/v1/crm/staff",
            authentication: .bearer(token),
            organisationId: organisationId
        )
        return response.staff.filter { !$0.id.isEmpty }
    }
}

enum PeopleRepositoryError: Error { case wrongKind, wrongRecord }

enum PeopleSection: String, CaseIterable, Identifiable {
    case people
    case organisations
    case groups
    case staff
    var id: Self {
        self
    }

    var title: String {
        switch self {
        case .people: "People"
        case .organisations: "Organisations"
        case .groups: "Groups"
        case .staff: "Staff"
        }
    }

    var kind: PartyKind? {
        switch self {
        case .people: .person
        case .organisations: .organisation
        case .groups: .partyGroup
        case .staff: nil
        }
    }
}

struct PeopleDirectoryState {
    var records: [PartyRecord] = []
    var query = ""
    var pageQuery = ""
    var pageCursor: String?
    var loaded = false
    var loading = false
    var failure: String?

    var nextCursor: String? { query == pageQuery ? pageCursor : nil }
}

@MainActor
@Observable
final class PeopleModel {
    let repository: any PeopleServing
    var selectedSection: PeopleSection = .people
    private(set) var directories = Dictionary(uniqueKeysWithValues: PeopleSection.allCases.map { (
        $0,
        PeopleDirectoryState()
    ) })
    private(set) var staff: [StaffMember] = []
    private(set) var staffLoaded = false
    private(set) var staffLoading = false
    private(set) var staffFailure: String?
    private var loadGenerations = Dictionary(uniqueKeysWithValues: PeopleSection.allCases.map { ($0, 0) })

    init(repository: any PeopleServing) {
        self.repository = repository
    }

    var query: String {
        get { directories[selectedSection]?.query ?? "" }
        set { directories[selectedSection]?.query = newValue }
    }

    var current: PeopleDirectoryState {
        directories[selectedSection] ?? PeopleDirectoryState()
    }

    func loadCurrent(reset: Bool = true) async {
        guard let kind = selectedSection.kind else {
            await loadStaff()
            return
        }
        let section = selectedSection
        let state = current
        guard reset || (!state.loading && state.nextCursor != nil) else { return }
        if reset {
            loadGenerations[section, default: 0] += 1
            directories[section]?.pageCursor = nil
        }
        let generation = loadGenerations[section, default: 0]
        let requestedQuery = state.query
        let requestedCursor = reset ? nil : state.nextCursor
        directories[section]?.loading = true
        directories[section]?.failure = nil
        defer {
            if loadGenerations[section] == generation { directories[section]?.loading = false }
        }
        do {
            let page = try await repository.list(kind: kind, query: requestedQuery, after: requestedCursor)
            guard loadGenerations[section] == generation, directories[section]?.query == requestedQuery else { return }
            if reset {
                directories[section]?.records = page.records
            } else {
                let existing = Set(state.records.map(\.id))
                directories[section]?.records.append(contentsOf: page.records.filter { !existing.contains($0.id) })
            }
            directories[section]?.pageQuery = requestedQuery
            directories[section]?.pageCursor = page.nextCursor
            directories[section]?.loaded = true
        } catch {
            guard loadGenerations[section] == generation, directories[section]?.query == requestedQuery else { return }
            directories[section]?.failure = featureErrorMessage(
                error,
                fallback: "\(section.title) could not be loaded."
            )
        }
    }

    func loadStaff() async {
        guard !staffLoading else { return }
        staffLoading = true
        staffFailure = nil
        defer { staffLoading = false }
        do {
            staff = try await repository.staff()
            staffLoaded = true
        } catch {
            staffFailure = featureErrorMessage(error, fallback: "Staff could not be loaded.")
        }
    }
}

@MainActor
@Observable
final class PartyDetailModel {
    private let repository: any PeopleServing
    let id: String
    private(set) var detail: PartyDetailResult?
    private(set) var isLoading = false
    private(set) var failure: String?

    init(id: String, repository: any PeopleServing) {
        self.id = id
        self.repository = repository
    }

    func load() async {
        isLoading = true
        failure = nil
        defer { isLoading = false }
        do { detail = try await repository.detail(id: id) }
        catch { failure = featureErrorMessage(error, fallback: "People details could not be loaded.") }
    }
}

#if DEBUG
    actor FixturePeopleRepository: PeopleServing {
        private let ada = PartyRecord(
            id: "person-1", kind: .person, revision: 4, archivedAt: nil,
            data: PeopleRecordData(
                displayName: "Ada Lovelace", givenName: "Ada", familyName: "Lovelace",
                assignedStaffId: nil, preferredChannel: "email",
                emails: [.init(value: "ada@example.test", label: "Work", preferred: true)],
                telephones: [.init(value: "+44 7700 900 142", label: "Mobile", preferred: true)],
                addresses: [], source: "Referral", legalName: nil, tradingName: nil,
                entityType: nil, registrationJurisdiction: nil, registrationNumber: nil, name: nil, purpose: nil
            ),
            legacyName: nil
        )

        func list(kind: PartyKind, query: String, after _: String?) async throws -> PeopleDirectoryResult {
            let records = kind == .person && (query.isEmpty || ada.name.localizedCaseInsensitiveContains(query)) ?
                [ada] : []
            return PeopleDirectoryResult(records: records, nextCursor: nil)
        }

        func detail(id: String) async throws -> PartyDetailResult {
            guard id == ada.id else { throw PeopleRepositoryError.wrongRecord }
            return PartyDetailResult(record: ada, linkedParties: [], archiveBlockedReason: nil)
        }

        func staff() async throws -> [StaffMember] {
            [.init(id: "staff-1", name: "Grace Hopper", email: "grace@example.test", phone: nil, roles: ["admin"])]
        }
    }
#endif

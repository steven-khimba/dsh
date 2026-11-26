import Foundation
import Observation

enum TodaySection: String { case attention, work, schedule }

enum TodayAttentionStage: String, Decodable, Equatable {
    case details
    case assets
    case campaign
}

struct TodayAttentionItem: Decodable, Equatable, Identifiable {
    let propertyId: String
    let address: String
    let action: String
    let stage: TodayAttentionStage
    var id: String {
        propertyId
    }
}

struct TodayFile: Decodable, Equatable, Identifiable {
    let id: String
    let filename: String
}

struct TodayWorkItem: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let updatedAt: Double
    let files: [TodayFile]
}

struct TodayDelivery: Decodable, Equatable {
    let deliveredAt: String
    let targetSessionId: String?
}

struct TodayScheduleItem: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let scheduledAt: String?
    let timezone: String
    let running: Bool
    let lastDelivery: TodayDelivery?
}

struct TodayDraftSummary: Decodable, Equatable, Identifiable {
    let id: String
    let kind: String
    let resourceId: String?
    let updatedAt: Double

    var title: String {
        switch kind {
        case "chat": "Unsent chat message"
        case "property-create": "New property draft"
        case "property-details", "property-facts", "property-assistant": "Property draft"
        case "marketing": "Marketing draft"
        case "transcript": "Transcript draft"
        case "brand": "Agency brand draft"
        case "schedule": "Scheduled task draft"
        default: "Private draft"
        }
    }

    var exactWebFragment: String? {
        switch kind {
        case "property-create": "properties/new"
        case "brand": "agency-brand"
        case "schedule": "scheduled"
        default: nil
        }
    }
}

struct TodayAttentionResponse: Decodable, Equatable {
    let section: String
    let items: [TodayAttentionItem]
    let updatedAt: String
    let attentionIncomplete: Bool?
    let attentionScanned: Int?
}

struct TodayWorkResponse: Decodable, Equatable {
    let section: String
    let items: [TodayWorkItem]
    let updatedAt: String
    let drafts: [TodayDraftSummary]?
    let propertyDraftsUnavailable: Bool?
}

struct TodayScheduleResponse: Decodable, Equatable {
    let section: String
    let items: [TodayScheduleItem]
    let updatedAt: String
}

protocol TodayServing: Sendable {
    func attention() async throws -> TodayAttentionResponse
    func work() async throws -> TodayWorkResponse
    func schedule() async throws -> TodayScheduleResponse
}

actor LiveTodayRepository: TodayServing {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationId: String

    init(api: APIClient, tokens: any AccessTokenProviding, organisationId: String) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
    }

    func attention() async throws -> TodayAttentionResponse {
        let token = try await tokens.validAccessToken()
        let response: TodayAttentionResponse = try await api.get(
            path: "/api/mobile/v1/today",
            queryItems: [URLQueryItem(name: "section", value: TodaySection.attention.rawValue)],
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard response.section == TodaySection.attention.rawValue else { throw TodayRepositoryError.unexpectedSection }
        return response
    }

    func work() async throws -> TodayWorkResponse {
        let token = try await tokens.validAccessToken()
        let response: TodayWorkResponse = try await api.get(
            path: "/api/mobile/v1/today",
            queryItems: [URLQueryItem(name: "section", value: TodaySection.work.rawValue)],
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard response.section == TodaySection.work.rawValue else { throw TodayRepositoryError.unexpectedSection }
        return response
    }

    func schedule() async throws -> TodayScheduleResponse {
        let token = try await tokens.validAccessToken()
        let response: TodayScheduleResponse = try await api.get(
            path: "/api/mobile/v1/today",
            queryItems: [URLQueryItem(name: "section", value: TodaySection.schedule.rawValue)],
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard response.section == TodaySection.schedule.rawValue else { throw TodayRepositoryError.unexpectedSection }
        return response
    }
}

enum TodayRepositoryError: Error, Equatable { case unexpectedSection }

enum SectionLoadState<Value: Sendable> {
    case idle
    case loading
    case loaded(Value)
    case failed(String)
}

@MainActor
@Observable
final class TodayModel {
    private let repository: any TodayServing
    private(set) var attention: SectionLoadState<TodayAttentionResponse> = .idle
    private(set) var work: SectionLoadState<TodayWorkResponse> = .idle
    private(set) var schedule: SectionLoadState<TodayScheduleResponse> = .idle

    init(repository: any TodayServing) {
        self.repository = repository
    }

    func loadAll() async {
        async let attention: Void = loadAttention()
        async let work: Void = loadWork()
        async let schedule: Void = loadSchedule()
        _ = await (attention, work, schedule)
    }

    func loadAttention() async {
        attention = .loading
        do { attention = try await .loaded(repository.attention()) }
        catch { attention = .failed(Self.message(for: error)) }
    }

    func loadWork() async {
        work = .loading
        do { work = try await .loaded(repository.work()) }
        catch { work = .failed(Self.message(for: error)) }
    }

    func loadSchedule() async {
        schedule = .loading
        do { schedule = try await .loaded(repository.schedule()) }
        catch { schedule = .failed(Self.message(for: error)) }
    }

    private static func message(for error: Error) -> String {
        if let apiError = error as? APIClientError {
            switch apiError {
            case let .server(_, envelope): return envelope.message
            case .organisationMismatch, .organisationResponseMissing:
                return "Your agency changed while this section was loading."
            default: break
            }
        }
        return "This section could not be loaded."
    }
}

#if DEBUG
    struct FixtureTodayRepository: TodayServing {
        func attention() async throws -> TodayAttentionResponse {
            TodayAttentionResponse(
                section: "attention",
                items: [.init(
                    propertyId: "property-1",
                    address: "Coach House Yard, Celbridge, Co. Kildare",
                    action: "Review property details",
                    stage: .details
                )],
                updatedAt: "2026-11-24T12:00:00Z",
                attentionIncomplete: false,
                attentionScanned: 1
            )
        }

        func work() async throws -> TodayWorkResponse {
            TodayWorkResponse(
                section: "work",
                items: [.init(
                    id: "conversation-1",
                    title: "Preparing the campaign",
                    updatedAt: 1_795_521_600_000,
                    files: []
                )],
                updatedAt: "2026-11-24T12:00:00Z",
                drafts: [],
                propertyDraftsUnavailable: false
            )
        }

        func schedule() async throws -> TodayScheduleResponse {
            TodayScheduleResponse(section: "schedule", items: [], updatedAt: "2026-11-24T12:00:00Z")
        }
    }
#endif

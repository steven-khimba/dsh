import Foundation

protocol CalendarServing: Sendable {
    func initial(start: Date, end: Date) async throws -> CalendarInitialResponse
    func event(id: String) async throws -> OfficeCalendarEvent
    func events(start: Date, end: Date, sourceIds: Set<String>) async throws -> [OfficeCalendarEvent]
    func create(fields: CalendarEventFields) async throws -> OfficeCalendarEvent
    func update(id: String, expectedRevision: Int, fields: CalendarEventFields) async throws -> OfficeCalendarEvent
    func delete(id: String, expectedRevision: Int) async throws
}

actor CalendarRepository: CalendarServing {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationId: String

    init(api: APIClient, tokens: any AccessTokenProviding, organisationId: String) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
    }

    func initial(start: Date, end: Date) async throws -> CalendarInitialResponse {
        try await api.get(
            path: "/api/mobile/v1/calendar-mock/initial",
            queryItems: range(start: start, end: end),
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func event(id: String) async throws -> OfficeCalendarEvent {
        let response: CalendarEventResponse = try await api.get(
            pathSegments: ["api", "mobile", "v1", "calendar-mock", "events", id],
            authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
        )
        guard response.event.id == id else { throw APIClientError.invalidResponseBody }
        return response.event
    }

    func events(start: Date, end: Date, sourceIds: Set<String>) async throws -> [OfficeCalendarEvent] {
        guard !sourceIds.isEmpty else { return [] }
        let response: CalendarEventsResponse = try await api.get(
            path: "/api/mobile/v1/calendar-mock/events",
            queryItems: range(start: start, end: end) + sourceIds.sorted().map { URLQueryItem(
                name: "calendar",
                value: $0
            ) },
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
        return response.events
    }

    func create(fields: CalendarEventFields) async throws -> OfficeCalendarEvent {
        let response: CalendarEventResponse = try await api.post(
            path: "/api/mobile/v1/calendar-mock/events",
            body: fields,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
        return response.event
    }

    func update(id: String, expectedRevision: Int, fields: CalendarEventFields) async throws -> OfficeCalendarEvent {
        let response: CalendarEventResponse = try await api.patch(
            path: "/api/mobile/v1/calendar-mock/events/\(id)",
            body: CalendarUpdateRequest(expectedRevision: expectedRevision, fields: fields),
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
        return response.event
    }

    func delete(id: String, expectedRevision: Int) async throws {
        try await api.delete(
            path: "/api/mobile/v1/calendar-mock/events/\(id)",
            body: CalendarDeleteRequest(expectedRevision: expectedRevision),
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    private func range(start: Date, end: Date) -> [URLQueryItem] {
        [
            URLQueryItem(name: "start", value: CalendarDateParser.instant(start)),
            URLQueryItem(name: "end", value: CalendarDateParser.instant(end)),
        ]
    }
}

private struct CalendarUpdateRequest: Encodable {
    let expectedRevision: Int
    let calendarId: String
    let title: String
    let start: String
    let end: String
    let allDay: Bool
    let location: String?
    let notes: String?

    init(expectedRevision: Int, fields: CalendarEventFields) {
        self.expectedRevision = expectedRevision
        calendarId = fields.calendarId
        title = fields.title
        start = fields.start
        end = fields.end
        allDay = fields.allDay
        location = fields.location
        notes = fields.notes
    }
}

private struct CalendarDeleteRequest: Encodable {
    let expectedRevision: Int
}

#if DEBUG
actor FixtureCalendarRepository: CalendarServing {
    private let source = OfficeCalendarSource(
        id: "fixture-calendar", name: "Agency", provider: "fixture",
        account: "agency@example.test", color: "#0066CC", readOnly: false, mock: true
    )
    private var stored: [OfficeCalendarEvent] = []

    func initial(start _: Date, end _: Date) async throws -> CalendarInitialResponse {
        if stored.isEmpty { stored = [makeEvent(id: "fixture-event", title: "Vendor update", start: Date())] }
        return CalendarInitialResponse(sources: [source], events: stored)
    }

    func event(id: String) async throws -> OfficeCalendarEvent {
        guard let event = stored.first(where: { $0.id == id }) else { throw APIClientError.invalidResponseBody }
        return event
    }

    func events(start _: Date, end _: Date, sourceIds: Set<String>) async throws -> [OfficeCalendarEvent] {
        sourceIds.contains(source.id) ? stored : []
    }

    func create(fields: CalendarEventFields) async throws -> OfficeCalendarEvent {
        let event = event(id: "created-event", revision: 1, fields: fields)
        stored.append(event)
        return event
    }

    func update(id: String, expectedRevision: Int, fields: CalendarEventFields) async throws -> OfficeCalendarEvent {
        let event = event(id: id, revision: expectedRevision + 1, fields: fields)
        stored.removeAll { $0.id == id }
        stored.append(event)
        return event
    }

    func delete(id: String, expectedRevision _: Int) async throws {
        stored.removeAll { $0.id == id }
    }

    private func makeEvent(id: String, title: String, start: Date) -> OfficeCalendarEvent {
        let end = start.addingTimeInterval(3600)
        return event(id: id, revision: 1, fields: CalendarEventFields(
            calendarId: source.id, title: title,
            start: CalendarDateParser.instant(start), end: CalendarDateParser.instant(end),
            allDay: false, location: "Celbridge", notes: "Fixture event"
        ))
    }

    private func event(id: String, revision: Int, fields: CalendarEventFields) -> OfficeCalendarEvent {
        OfficeCalendarEvent(
            id: id, calendarId: fields.calendarId, title: fields.title, start: fields.start, end: fields.end,
            allDay: fields.allDay, location: fields.location, notes: fields.notes, revision: revision,
            createdAt: "2026-11-26T12:00:00.000Z", updatedAt: "2026-11-26T12:00:00.000Z", mock: true
        )
    }
}
#endif

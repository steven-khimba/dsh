@testable import DSHOffice
import Foundation
import Testing

@MainActor
struct CalendarModelTests {
    @Test func loadsSyntheticSourcesAndFiltersSelectedDayAgenda() async throws {
        let fixture = CalendarServiceFixture()
        let day = try #require(CalendarDateParser.date(from: "2026-11-24T00:00:00.000Z"))
        let model = CalendarModel(service: fixture, selectedDay: day, calendar: utcCalendar)

        await model.load()

        #expect(model.sources.map(\.id) == ["personal", "agency"])
        #expect(model.selectedSourceIds == ["personal", "agency"])
        #expect(model.eventsForSelectedDay.map(\.title) == ["Valuation", "Team meeting"])
        #expect(model.eventCount(on: day) == 2)

        await model.toggleSource("agency")
        #expect(model.eventsForSelectedDay.map(\.title) == ["Valuation"])
        #expect(model.eventCount(on: day) == 1)
        #expect(await fixture.lastSourceIds == ["personal"])
    }

    @Test func savesWithRevisionAndRemovesOnlyAfterOwnerAcknowledges() async throws {
        let fixture = CalendarServiceFixture()
        let day = try #require(CalendarDateParser.date(from: "2026-11-24T00:00:00.000Z"))
        let model = CalendarModel(service: fixture, selectedDay: day, calendar: utcCalendar)
        await model.load()
        let current = try #require(model.events.first)
        let fields = CalendarEventFields(
            calendarId: current.calendarId,
            title: "Updated",
            start: current.start,
            end: current.end,
            allDay: false,
            location: nil,
            notes: nil
        )

        #expect(await model.save(fields: fields, existing: current))
        #expect(await fixture.updatedRevision == 1)
        let updated = try #require(model.events.first(where: { $0.id == current.id }))
        #expect(updated.title == "Updated")
        #expect(updated.revision == 2)

        #expect(await model.delete(updated))
        #expect(await fixture.deletedRevision == 2)
        #expect(!model.events.contains(where: { $0.id == current.id }))
    }

    @Test func allDayFieldsUseCalendarDatesAndExclusiveEnd() throws {
        let start = try #require(CalendarDateParser.date(from: "2026-07-13T12:00:00.000Z"))
        let next = try #require(utcCalendar.date(byAdding: .day, value: 1, to: start))
        #expect(CalendarDateParser.allDay(start, calendar: utcCalendar) == "2026-07-13T00:00:00.000Z")
        #expect(CalendarDateParser.allDay(next, calendar: utcCalendar) == "2026-07-14T00:00:00.000Z")
    }

    @Test func springClockChangeUsesOneLocalDayAndQueriesItsUTCDate() async throws {
        var dublin = utcCalendar
        dublin.timeZone = try #require(TimeZone(identifier: "Europe/Dublin"))
        let day = try instant("2026-03-29T12:00:00Z")
        let fixture = CalendarServiceFixture()
        let model = CalendarModel(service: fixture, selectedDay: day, calendar: dublin)
        model.mode = .day

        await model.load()

        #expect(model.visibleDays() == [dublin.startOfDay(for: day)])
        let range = try #require(await fixture.lastRange)
        #expect(range.start == (try instant("2026-03-29T00:00:00Z")))
        #expect(range.end == (try instant("2026-03-30T00:00:00Z")))
        await model.moveSelection(by: 1)
        #expect(model.selectedDay == (try instant("2026-03-29T23:00:00Z")))
    }

    @Test func allDayAndOvernightEventsAppearOnTheirLocalDates() async throws {
        var sanFrancisco = utcCalendar
        sanFrancisco.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let fixture = CalendarServiceFixture()
        let allDay = fixtureEvent(
            id: "all-day", calendarId: "personal", title: "Office closed",
            start: "2026-07-13T00:00:00Z", end: "2026-07-15T00:00:00Z", allDay: true
        )
        let overnight = fixtureEvent(
            id: "overnight", calendarId: "personal", title: "Overnight",
            start: "2026-07-14T06:00:00Z", end: "2026-07-14T09:00:00Z"
        )
        await fixture.replaceEvents([allDay, overnight])
        let thirteenth = try instant("2026-07-13T07:00:00Z")
        let fourteenth = try instant("2026-07-14T07:00:00Z")
        let fifteenth = try instant("2026-07-15T07:00:00Z")
        let model = CalendarModel(service: fixture, selectedDay: thirteenth, calendar: sanFrancisco)
        model.mode = .day

        await model.load()

        #expect(model.eventsForSelectedDay.map(\.id) == ["all-day", "overnight"])
        #expect(model.markedDays(in: [thirteenth, fourteenth, fifteenth]) == [thirteenth, fourteenth])
        let range = try #require(await fixture.lastRange)
        #expect(range.start == (try instant("2026-07-13T00:00:00Z")))
        #expect(range.end == fourteenth)
    }

    @Test func failedCalendarMutationPreservesItsMessageAfterRefreshing() async throws {
        let fixture = CalendarServiceFixture()
        let day = try instant("2026-11-24T00:00:00Z")
        let model = CalendarModel(service: fixture, selectedDay: day, calendar: utcCalendar)
        await model.load()
        let current = try #require(model.events.first)
        await fixture.rejectMutations()

        #expect(await !model.delete(current))
        #expect(model.mutationError == "Calendar could not be updated. Try again.")
        #expect(model.events.contains(current))
    }

    private func instant(_ value: String) throws -> Date {
        try #require(CalendarDateParser.date(from: value))
    }

    private var utcCalendar: Calendar {
        var value = Calendar(identifier: .gregorian)
        value.timeZone = TimeZone(identifier: "GMT") ?? .current
        value.firstWeekday = 2
        return value
    }
}

private actor CalendarServiceFixture: CalendarServing {
    func event(id: String) async throws -> OfficeCalendarEvent {
        try #require(stored.first { $0.id == id })
    }
    var lastSourceIds: Set<String> = []
    var updatedRevision: Int?
    var deletedRevision: Int?
    var lastRange: DateInterval?
    private var rejectsMutations = false
    private var stored: [OfficeCalendarEvent] = [
        fixtureEvent(
            id: "one",
            calendarId: "personal",
            title: "Valuation",
            start: "2026-11-24T09:00:00.000Z",
            end: "2026-11-24T10:00:00.000Z"
        ),
        fixtureEvent(
            id: "two",
            calendarId: "agency",
            title: "Team meeting",
            start: "2026-11-24T11:00:00.000Z",
            end: "2026-11-24T12:00:00.000Z"
        ),
        fixtureEvent(
            id: "three",
            calendarId: "personal",
            title: "Tomorrow",
            start: "2026-11-25T09:00:00.000Z",
            end: "2026-11-25T10:00:00.000Z"
        ),
    ]

    func replaceEvents(_ events: [OfficeCalendarEvent]) {
        stored = events
    }

    func rejectMutations() {
        rejectsMutations = true
    }

    func initial(start: Date, end: Date) async throws -> CalendarInitialResponse {
        lastRange = DateInterval(start: start, end: end)
        return CalendarInitialResponse(sources: [
            OfficeCalendarSource(
                id: "personal",
                name: "My calendar",
                provider: "google",
                account: "primary@example.test",
                color: "#2563eb",
                readOnly: false,
                mock: true
            ),
            OfficeCalendarSource(
                id: "agency",
                name: "Agency",
                provider: "outlook",
                account: "agency@example.test",
                color: "#d97706",
                readOnly: true,
                mock: true
            ),
        ], events: stored)
    }

    func events(start _: Date, end _: Date, sourceIds: Set<String>) async throws -> [OfficeCalendarEvent] {
        lastSourceIds = sourceIds
        return stored.filter { sourceIds.contains($0.calendarId) }
    }

    func create(fields: CalendarEventFields) async throws -> OfficeCalendarEvent {
        let value = fixtureEvent(
            id: "created",
            calendarId: fields.calendarId,
            title: fields.title,
            start: fields.start,
            end: fields.end
        )
        stored.append(value)
        return value
    }

    func update(id: String, expectedRevision: Int, fields: CalendarEventFields) async throws -> OfficeCalendarEvent {
        updatedRevision = expectedRevision
        let value = OfficeCalendarEvent(
            id: id,
            calendarId: fields.calendarId,
            title: fields.title,
            start: fields.start,
            end: fields.end,
            allDay: fields.allDay,
            location: fields.location,
            notes: fields.notes,
            revision: expectedRevision + 1,
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: "2026-11-24T12:00:00.000Z",
            mock: true
        )
        stored.removeAll { $0.id == id }
        stored.append(value)
        return value
    }

    func delete(id: String, expectedRevision: Int) async throws {
        if rejectsMutations { throw URLError(.cannotConnectToHost) }
        deletedRevision = expectedRevision
        stored.removeAll { $0.id == id }
    }
}

private func fixtureEvent(
    id: String,
    calendarId: String,
    title: String,
    start: String,
    end: String,
    allDay: Bool = false
) -> OfficeCalendarEvent {
    OfficeCalendarEvent(
        id: id,
        calendarId: calendarId,
        title: title,
        start: start,
        end: end,
        allDay: allDay,
        location: nil,
        notes: nil,
        revision: 1,
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
        mock: true
    )
}

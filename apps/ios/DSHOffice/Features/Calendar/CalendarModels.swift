import Foundation

struct OfficeCalendarSource: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let provider: String
    let account: String
    let color: String
    let readOnly: Bool
    let mock: Bool
}

struct OfficeCalendarEvent: Codable, Identifiable, Equatable {
    let id: String
    let calendarId: String
    let title: String
    let start: String
    let end: String
    let allDay: Bool
    let location: String?
    let notes: String?
    let revision: Int
    let createdAt: String
    let updatedAt: String
    let mock: Bool

    var startDate: Date? {
        CalendarDateParser.date(from: start)
    }

    var endDate: Date? {
        CalendarDateParser.date(from: end)
    }

    func interval(in calendar: Calendar) -> DateInterval? {
        let start = allDay ? CalendarDateParser.localDay(from: start, calendar: calendar) : startDate
        let end = allDay ? CalendarDateParser.localDay(from: end, calendar: calendar) : endDate
        guard let start, let end, start < end else { return nil }
        return DateInterval(start: start, end: end)
    }
}

struct CalendarEventFields: Codable, Equatable {
    let calendarId: String
    let title: String
    let start: String
    let end: String
    let allDay: Bool
    let location: String?
    let notes: String?
}

struct CalendarInitialResponse: Decodable {
    let sources: [OfficeCalendarSource]
    let events: [OfficeCalendarEvent]
}

struct CalendarEventsResponse: Decodable {
    let events: [OfficeCalendarEvent]
}

struct CalendarEventResponse: Decodable {
    let event: OfficeCalendarEvent
}

enum CalendarDateParser {
    static func date(from value: String) -> Date? {
        try? Date(value, strategy: .iso8601)
    }

    static func instant(_ value: Date) -> String {
        value.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }

    static func allDay(_ value: Date, calendar: Calendar = .current) -> String {
        let components = gregorian(in: calendar.timeZone).dateComponents([.year, .month, .day], from: value)
        return String(
            format: "%04d-%02d-%02dT00:00:00.000Z",
            components.year ?? 0,
            components.month ?? 0,
            components.day ?? 0
        )
    }

    static func localDay(from value: String, calendar: Calendar) -> Date? {
        guard let instant = date(from: value) else { return nil }
        let utc = gregorian(in: .gmt)
        let local = gregorian(in: calendar.timeZone)
        let day = utc.dateComponents([.year, .month, .day], from: instant)
        return local.date(from: day).map(local.startOfDay(for:))
    }

    static func utcDay(for value: Date, calendar: Calendar) -> Date? {
        let local = gregorian(in: calendar.timeZone)
        let day = local.dateComponents([.year, .month, .day], from: value)
        return gregorian(in: .gmt).date(from: day)
    }

    private static func gregorian(in timeZone: TimeZone) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        return calendar
    }
}

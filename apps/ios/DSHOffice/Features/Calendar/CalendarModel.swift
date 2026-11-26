import Foundation
import Observation

enum CalendarDisplayMode: String, CaseIterable, Identifiable {
    case day
    case week
    case month
    var id: Self {
        self
    }
}

@MainActor
@Observable
final class CalendarModel {
    let service: any CalendarServing
    private let calendar: Calendar

    var mode: CalendarDisplayMode = .month
    var selectedDay: Date
    private(set) var sources: [OfficeCalendarSource] = []
    private(set) var events: [OfficeCalendarEvent] = []
    private(set) var selectedSourceIds: Set<String> = []
    private(set) var loading = false
    private(set) var errorMessage: String?
    private(set) var mutationError: String?
    private var loadGeneration = 0
    var editedEvent: OfficeCalendarEvent?
    var creatingEvent = false

    init(service: any CalendarServing, selectedDay: Date = Date(), calendar: Calendar = .current) {
        self.service = service
        self.calendar = calendar
        self.selectedDay = calendar.startOfDay(for: selectedDay)
    }

    var eventsForSelectedDay: [OfficeCalendarEvent] {
        events(on: selectedDay)
    }

    func eventCount(on day: Date) -> Int {
        events(on: day).count
    }

    private func events(on day: Date) -> [OfficeCalendarEvent] {
        guard let day = calendar.dateInterval(of: .day, for: day) else { return [] }
        return visibleEvents
            .filter { intersects($0.interval, day) }
            .sorted { ($0.interval.start, $0.event.id) < ($1.interval.start, $1.event.id) }
            .map(\.event)
    }

    func markedDays(in days: [Date]) -> Set<Date> {
        let intervals = visibleEvents.map(\.interval)
        return Set(days.filter { day in
            guard let day = calendar.dateInterval(of: .day, for: day) else { return false }
            return intervals.contains { intersects($0, day) }
        })
    }

    private var visibleEvents: [(event: OfficeCalendarEvent, interval: DateInterval)] {
        events.compactMap { event in
            guard selectedSourceIds.contains(event.calendarId),
                  let interval = event.interval(in: calendar) else { return nil }
            return (event, interval)
        }
    }

    private func intersects(_ left: DateInterval, _ right: DateInterval) -> Bool {
        left.end > right.start && left.start < right.end
    }

    func load() async {
        let generation = beginLoad()
        defer { if loadGeneration == generation { loading = false } }
        do {
            let bounds = queryBounds()
            let initial = try await service.initial(start: bounds.start, end: bounds.end)
            guard loadGeneration == generation, !Task.isCancelled else { return }
            sources = initial.sources
            if selectedSourceIds.isEmpty { selectedSourceIds = Set(initial.sources.map(\.id)) }
            events = initial.events
        } catch {
            guard loadGeneration == generation, !Task.isCancelled else { return }
            errorMessage = calendarErrorMessage(error)
        }
    }

    func refresh() async {
        if sources.isEmpty {
            await load()
            return
        }
        let generation = beginLoad()
        defer { if loadGeneration == generation { loading = false } }
        do {
            let bounds = queryBounds()
            let result = try await service.events(start: bounds.start, end: bounds.end, sourceIds: selectedSourceIds)
            guard loadGeneration == generation, !Task.isCancelled else { return }
            events = result
        } catch {
            guard loadGeneration == generation, !Task.isCancelled else { return }
            errorMessage = calendarErrorMessage(error)
        }
    }

    func select(_ day: Date) async {
        selectedDay = calendar.startOfDay(for: day)
        await refresh()
    }

    func moveSelection(by offset: Int) async {
        let component: Calendar.Component = switch mode {
        case .day: .day
        case .week: .weekOfYear
        case .month: .month
        }
        if let day = calendar.date(byAdding: component, value: offset, to: selectedDay) {
            await select(day)
        }
    }

    func setMode(_ newMode: CalendarDisplayMode) async {
        mode = newMode
        await refresh()
    }

    func toggleSource(_ id: String) async {
        if selectedSourceIds.contains(id) { selectedSourceIds.remove(id) } else { selectedSourceIds.insert(id) }
        await refresh()
    }

    func save(fields: CalendarEventFields, existing: OfficeCalendarEvent?) async -> Bool {
        mutationError = nil
        do {
            let saved = if let existing {
                try await service.update(id: existing.id, expectedRevision: existing.revision, fields: fields)
            } else {
                try await service.create(fields: fields)
            }
            replace(saved)
            editedEvent = nil
            creatingEvent = false
            if loading { await refresh() }
            return true
        } catch {
            mutationError = calendarErrorMessage(error)
            await refresh()
            return false
        }
    }

    func delete(_ event: OfficeCalendarEvent) async -> Bool {
        mutationError = nil
        do {
            try await service.delete(id: event.id, expectedRevision: event.revision)
            events.removeAll { $0.id == event.id }
            editedEvent = nil
            if loading { await refresh() }
            return true
        } catch {
            mutationError = calendarErrorMessage(error)
            await refresh()
            return false
        }
    }

    func clearMutationError() {
        mutationError = nil
    }

    private func beginLoad() -> Int {
        loadGeneration += 1
        loading = true
        errorMessage = nil
        return loadGeneration
    }

    func source(for event: OfficeCalendarEvent) -> OfficeCalendarSource? {
        sources.first { $0.id == event.calendarId }
    }

    func visibleDays() -> [Date] {
        let interval: DateInterval
        switch mode {
        case .day:
            return [calendar.startOfDay(for: selectedDay)]
        case .week:
            interval = calendar.dateInterval(of: .weekOfYear, for: selectedDay)
                ?? DateInterval(start: calendar.startOfDay(for: selectedDay), duration: 7 * 86400)
        case .month:
            let month = calendar.dateInterval(of: .month, for: selectedDay)
                ?? DateInterval(start: calendar.startOfDay(for: selectedDay), duration: 31 * 86400)
            let start = calendar.dateInterval(of: .weekOfYear, for: month.start)?.start ?? month.start
            let finalDay = calendar.date(byAdding: .second, value: -1, to: month.end) ?? month.end
            let end = calendar.dateInterval(of: .weekOfYear, for: finalDay)?.end ?? month.end
            interval = DateInterval(start: start, end: end)
        }
        return calendar.generateDays(inside: interval)
    }

    private func queryBounds() -> DateInterval {
        let days = visibleDays()
        let start = days.first ?? calendar.startOfDay(for: selectedDay)
        let lastDay = days.last ?? selectedDay
        let end = calendar.dateInterval(of: .day, for: lastDay)?.end ?? lastDay.addingTimeInterval(86400)
        // Timed events use local-day instants. The owner stores all-day boundaries as UTC civil dates.
        let utcStart = CalendarDateParser.utcDay(for: start, calendar: calendar) ?? start
        let utcEnd = CalendarDateParser.utcDay(for: end, calendar: calendar) ?? end
        return DateInterval(start: min(start, utcStart), end: max(end, utcEnd))
    }

    private func replace(_ event: OfficeCalendarEvent) {
        events.removeAll { $0.id == event.id }
        events.append(event)
    }

    private func calendarErrorMessage(_ error: Error) -> String {
        if case let APIClientError.server(_, envelope) = error { return envelope.message }
        return "Calendar could not be updated. Try again."
    }
}

private extension Calendar {
    func generateDays(inside interval: DateInterval) -> [Date] {
        var days: [Date] = []
        var day = startOfDay(for: interval.start)
        while day < interval.end {
            days.append(day)
            guard let next = dateInterval(of: .day, for: day)?.end, next > day else { break }
            day = next
        }
        return days
    }
}

import SwiftUI

struct CalendarEventEditor: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: CalendarModel
    let event: OfficeCalendarEvent?
    let initialSource: OfficeCalendarSource

    @State private var calendarId: String
    @State private var title: String
    @State private var start: Date
    @State private var end: Date
    @State private var allDay: Bool
    @State private var location: String
    @State private var notes: String
    @State private var saving = false
    @State private var showingDelete = false

    init(model: CalendarModel, event: OfficeCalendarEvent?, initialSource: OfficeCalendarSource, selectedDay: Date) {
        self.model = model
        self.event = event
        self.initialSource = initialSource
        let defaultStart = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: selectedDay) ?? selectedDay
        _calendarId = State(initialValue: event?.calendarId ?? initialSource.id)
        _title = State(initialValue: event?.title ?? "")
        let existingInterval = event?.interval(in: .current)
        _start = State(initialValue: existingInterval?.start ?? defaultStart)
        let defaultEnd = Calendar.current.date(
            byAdding: .hour,
            value: 1,
            to: defaultStart
        ) ?? defaultStart.addingTimeInterval(3600)
        let existingEnd = if event?.allDay == true, let end = existingInterval?.end {
            Calendar.current.date(byAdding: .day, value: -1, to: end) ?? end
        } else {
            existingInterval?.end ?? defaultEnd
        }
        _end = State(initialValue: existingEnd)
        _allDay = State(initialValue: event?.allDay ?? false)
        _location = State(initialValue: event?.location ?? "")
        _notes = State(initialValue: event?.notes ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                if readOnlyEvent {
                    Section {
                        Label(
                            "This event is read-only. Changes must be made in its source calendar.",
                            systemImage: "lock"
                        )
                        .foregroundStyle(OfficeTheme.secondaryText)
                    }
                }
                eventFields
                Section {
                    Label(
                        "This is a synthetic workspace calendar. It does not create a provider event.",
                        systemImage: "info.circle"
                    )
                    .foregroundStyle(OfficeTheme.secondaryText)
                }
                if event != nil, !selectedSourceReadOnly {
                    Section { Button("Delete event", role: .destructive) { showingDelete = true }.disabled(saving) }
                }
                if let error = model.mutationError {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle(event == nil ? "New event" : "Event")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(!valid || saving || selectedSourceReadOnly)
                }
            }
            .confirmationDialog("Delete this event?", isPresented: $showingDelete, titleVisibility: .visible) {
                Button("Delete event", role: .destructive) { Task { await remove() } }
            }
            .onAppear { model.clearMutationError() }
        }
    }

    private var eventFields: some View {
        Group {
            Section {
                TextField("Title", text: $title)
                Picker("Calendar", selection: $calendarId) {
                    ForEach(model.sources) { source in
                        Text(source.readOnly ? "\(source.name) · Read-only" : source.name).tag(source.id)
                    }
                }
                Toggle("All day", isOn: $allDay)
                DatePicker(
                    "Starts",
                    selection: $start,
                    displayedComponents: allDay ? .date : [.date, .hourAndMinute]
                )
                DatePicker(
                    allDay ? "Last day" : "Ends",
                    selection: $end,
                    in: (allDay ? Calendar.current.startOfDay(for: start) : start)...,
                    displayedComponents: allDay ? .date : [.date, .hourAndMinute]
                )
            }
            Section {
                TextField("Location", text: $location)
                TextField("Notes", text: $notes, axis: .vertical).lineLimit(3 ... 8)
            }
        }
        .disabled(readOnlyEvent)
    }

    private var selectedSourceReadOnly: Bool {
        model.sources.first(where: { $0.id == calendarId })?.readOnly ?? true
    }

    private var readOnlyEvent: Bool {
        event != nil && selectedSourceReadOnly
    }

    private var valid: Bool {
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        guard allDay else { return end > start }
        return Calendar.current.startOfDay(for: end) >= Calendar.current.startOfDay(for: start)
    }

    private func fields() -> CalendarEventFields {
        let eventStart: String
        let eventEnd: String
        if allDay {
            eventStart = CalendarDateParser.allDay(start)
            let exclusiveEnd = Calendar.current.dateInterval(of: .day, for: end)?.end
                ?? end.addingTimeInterval(86400)
            eventEnd = CalendarDateParser.allDay(exclusiveEnd)
        } else {
            eventStart = CalendarDateParser.instant(start)
            eventEnd = CalendarDateParser.instant(end)
        }
        return CalendarEventFields(
            calendarId: calendarId,
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            start: eventStart,
            end: eventEnd,
            allDay: allDay,
            location: location.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            notes: notes.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        )
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        let saved = await model.save(fields: fields(), existing: event)
        saving = false
        if saved { dismiss() }
    }

    private func remove() async {
        guard !saving, let event else { return }
        saving = true
        let removed = await model.delete(event)
        saving = false
        if removed { dismiss() }
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}

import SwiftUI

struct CalendarView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var choosingDate = false
    @State private var dateDraft = Date.now
    @Bindable var model: CalendarModel

    var body: some View {
        VStack(spacing: 0) {
            if !usesAccessibleDatePicker {
                VStack(spacing: 0) {
                    header
                    dayPicker
                }
                .padding(.vertical, 8)
                .officePanel()
                .padding(.horizontal, OfficeTheme.pageMargin)
            }
            agenda
        }
        .background(OfficeTheme.canvas)
        .navigationTitle("Calendar")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { sourceMenu }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if usesAccessibleDatePicker { calendarOptions }
                Button { model.creatingEvent = true } label: { Label("New event", systemImage: "plus") }
                    .disabled(model.sources.allSatisfy(\.readOnly))
            }
        }
        .task { if model.sources.isEmpty { await model.load() } }
        .refreshable { await model.refresh() }
        .sheet(isPresented: $choosingDate) { datePickerSheet }
        .sheet(isPresented: $model.creatingEvent) {
            if let source = model.sources.first(where: { !$0.readOnly }) {
                CalendarEventEditor(model: model, event: nil, initialSource: source, selectedDay: model.selectedDay)
            }
        }
        .sheet(item: $model.editedEvent) { event in
            if let source = model.source(for: event) {
                CalendarEventEditor(model: model, event: event, initialSource: source, selectedDay: model.selectedDay)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen.calendar")
    }

    private var header: some View {
        VStack(spacing: 12) {
            HStack {
                Button { Task { await model.moveSelection(by: -1) } } label: {
                    Image(systemName: "chevron.left").frame(width: 44, height: 44)
                }
                .accessibilityLabel("Previous \(model.mode.rawValue)")
                Spacer()
                Text(model.selectedDay.formatted(.dateTime.month(.wide).year()))
                    .font(.headline)
                Spacer()
                Button { Task { await model.moveSelection(by: 1) } } label: {
                    Image(systemName: "chevron.right").frame(width: 44, height: 44)
                }
                .accessibilityLabel("Next \(model.mode.rawValue)")
            }
            calendarModeSelection.pickerStyle(.segmented)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 12)
    }

    private var calendarOptions: some View {
        Menu("Calendar options", systemImage: "calendar.badge.clock") {
            calendarModeSelection
            Button("Previous \(model.mode.rawValue)") { Task { await model.moveSelection(by: -1) } }
            Button("Next \(model.mode.rawValue)") { Task { await model.moveSelection(by: 1) } }
        }
    }

    private var calendarModeSelection: some View {
        Picker("Calendar view", selection: Binding(
            get: { model.mode },
            set: { value in Task { await model.setMode(value) } }
        )) {
            ForEach(CalendarDisplayMode.allCases) { mode in Text(mode.rawValue.capitalized).tag(mode) }
        }
    }

    private var chooseDateButton: some View {
        let dateLabel = model.selectedDay.formatted(.dateTime.day().month(.abbreviated).year())
        return Button {
            dateDraft = model.selectedDay
            choosingDate = true
        } label: {
            HStack(spacing: 8) {
                Text(dateLabel)
                    .font(.subheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .frame(minHeight: OfficeTheme.minimumTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(OfficeTheme.accent)
        .accessibilityLabel(dateLabel)
        .accessibilityHint("Opens the date picker")
        .accessibilityIdentifier("calendar.chooseDate")
    }

    private var datePickerSheet: some View {
        NavigationStack {
            ScrollView {
                DatePicker("Selected date", selection: $dateDraft, displayedComponents: .date)
                .datePickerStyle(.wheel)
                .labelsHidden()
                .frame(maxWidth: .infinity)
            }
            .background(OfficeTheme.canvas)
            .navigationTitle("Choose date")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { choosingDate = false }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        let day = dateDraft
                        choosingDate = false
                        Task { await model.select(day) }
                    }
                }
            }
        }
    }

    private var usesAccessibleDatePicker: Bool {
        dynamicTypeSize.isAccessibilitySize
    }

    @ViewBuilder private var dayPicker: some View {
        let days = model.visibleDays()
        if model.mode == .month {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2), count: 7), spacing: 4) {
                ForEach(Array(monthWeekdaySymbols.enumerated()), id: \.offset) { _, weekday in
                    Text(weekday).font(.caption2).foregroundStyle(OfficeTheme.secondaryText)
                }
                ForEach(days, id: \.self) { day in
                    dayButton(day, compact: true, eventCount: model.eventCount(on: day))
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(days, id: \.self) { day in
                        dayButton(day, compact: false, eventCount: model.eventCount(on: day))
                    }
                }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            }
        }
    }

    private var monthWeekdaySymbols: [String] {
        let calendar = Calendar.current
        let symbols = calendar.veryShortStandaloneWeekdaySymbols
        let offset = calendar.firstWeekday - 1
        return Array(symbols.dropFirst(offset)) + Array(symbols.prefix(offset))
    }

    private func dayButton(_ day: Date, compact: Bool, eventCount: Int) -> some View {
        let selected = Calendar.current.isDate(day, inSameDayAs: model.selectedDay)
        return Button { Task { await model.select(day) } } label: {
            VStack(spacing: 3) {
                if !compact { Text(day.formatted(.dateTime.weekday(.abbreviated))).font(.caption2) }
                Text(day.formatted(.dateTime.day())).font(.body.weight(selected ? .semibold : .regular))
                Circle().fill(eventCount > 0 ? OfficeTheme.accent : .clear).frame(width: 4, height: 4)
            }
            .frame(maxWidth: compact ? .infinity : nil, minHeight: 44)
            .padding(.horizontal, compact ? 0 : 12)
            .foregroundStyle(selected ? OfficeTheme.accent : OfficeTheme.primaryText)
            .background(
                selected ? OfficeTheme.accentWash : .clear,
                in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(day.formatted(date: .complete, time: .omitted))
        .accessibilityValue(eventCount == 1 ? "1 event" : "\(eventCount) events")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var agenda: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if usesAccessibleDatePicker {
                    chooseDateButton
                        .padding(.vertical, 4)
                } else {
                    Text(model.selectedDay.formatted(date: .complete, time: .omitted))
                        .font(.headline).padding(.vertical, 16)
                }
                if let message = model.errorMessage {
                    ContentUnavailableView(
                        "Calendar unavailable",
                        systemImage: "exclamationmark.triangle",
                        description: Text(message)
                    )
                    Button("Try again") { Task { await model.refresh() } }.officeProminentAction()
                } else if model.eventsForSelectedDay.isEmpty {
                    if model.loading {
                        ProgressView("Loading events").frame(maxWidth: .infinity).padding(.vertical, 16)
                    } else {
                        ContentUnavailableView(
                            "No events",
                            systemImage: "calendar",
                            description: Text("There are no events for this day in the selected calendars.")
                        )
                    }
                } else {
                    ForEach(model.eventsForSelectedDay) { event in
                        eventButton(event)
                        Divider()
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, OfficeTheme.pageMargin)
        }
    }

    private func eventButton(_ event: OfficeCalendarEvent) -> some View {
        let source = model.source(for: event)
        let readOnly = source?.readOnly == true
        return Button { model.editedEvent = event } label: {
            CalendarEventRow(event: event, source: source)
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .accessibilityLabel(event.title)
        .accessibilityValue(eventAccessibilityValue(event, source: source))
        .accessibilityHint(readOnly ? "Opens a read-only event" : "Opens the event editor")
        .accessibilityIdentifier("calendar.event.\(event.id)")
    }

    private func eventAccessibilityValue(_ event: OfficeCalendarEvent, source: OfficeCalendarSource?) -> String {
        let time = event.allDay ? "All day" : eventTime(event)
        return [time, event.location, source?.name, source?.readOnly == true ? "Read-only" : nil]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
    }

    private func eventTime(_ event: OfficeCalendarEvent) -> String {
        guard let start = event.startDate, let end = event.endDate else { return "Time unavailable" }
        let startText = start.formatted(date: .omitted, time: .shortened)
        let endText = end.formatted(date: .omitted, time: .shortened)
        return "\(startText) to \(endText)"
    }

    private var sourceMenu: some View {
        Menu {
            Section("Synthetic calendars") {
                ForEach(model.sources) { source in
                    Button { Task { await model.toggleSource(source.id) } } label: {
                        Label(
                            source.name,
                            systemImage: model.selectedSourceIds.contains(source.id)
                                ? "checkmark.circle.fill" : "circle"
                        )
                    }
                }
            }
        } label: { Label("Calendars", systemImage: "line.3.horizontal.decrease.circle") }
    }

}

private struct CalendarEventRow: View {
    let event: OfficeCalendarEvent
    let source: OfficeCalendarSource?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            RoundedRectangle(cornerRadius: 2).fill(Color(calendarHex: source?.color)).frame(width: 4, height: 48)
            VStack(alignment: .leading, spacing: 4) {
                Text(event.title).font(.body.weight(.medium)).foregroundStyle(OfficeTheme.primaryText)
                Text(event.allDay ? "All day" : eventTime)
                    .font(.subheadline).foregroundStyle(OfficeTheme.secondaryText)
                if let location = event.location {
                    Label(location, systemImage: "mappin").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                }
                Text(sourceDescription)
                    .font(.caption2).foregroundStyle(OfficeTheme.secondaryText)
            }
            Spacer()
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
        }
        .padding(.vertical, 12)
    }

    private var sourceDescription: String {
        let name = source?.name ?? "Calendar"
        return source?.readOnly == true ? "\(name) · Synthetic · Read-only" : "\(name) · Synthetic"
    }

    private var eventTime: String {
        guard let start = event.startDate, let end = event.endDate else { return "Time unavailable" }
        return "\(start.formatted(date: .omitted, time: .shortened))–\(end.formatted(date: .omitted, time: .shortened))"
    }
}

private extension Color {
    init(calendarHex value: String?) {
        let hex = value?.trimmingCharacters(in: CharacterSet.alphanumerics.inverted) ?? "0066CC"
        guard hex.count == 6, let number = UInt64(hex, radix: 16) else { self = OfficeTheme.accent; return }
        self.init(
            .sRGB,
            red: Double((number >> 16) & 0xFF) / 255,
            green: Double((number >> 8) & 0xFF) / 255,
            blue: Double(number & 0xFF) / 255,
            opacity: 1
        )
    }
}

import SwiftUI

struct TodoSourceView: View {
    let task: TodoTask
    let index: Int
    let owner: any TodoSourceServing
    let context: TodoSourceContext

    @State private var content: TodoSourceContent?
    @State private var failure: String?
    @State private var attempt = 0

    var body: some View {
        Group {
            if let content {
                sourceBody(content)
            } else if let failure {
                ContentUnavailableView {
                    Label("Linked item unavailable", systemImage: "link")
                } description: {
                    Text(failure)
                } actions: {
                    Button("Try again") { attempt += 1 }
                }
            } else {
                ProgressView("Checking linked item…")
            }
        }
        .task(id: attempt) { await load() }
        .onDisappear {
            if let opened = content, case .file = opened {
                content = nil
                Task { await context.release(opened) }
            }
        }
    }

    private func load() async {
        failure = nil
        do {
            let loaded = try await context.open(task: task, index: index, through: owner)
            guard !Task.isCancelled else { await context.release(loaded); return }
            content = loaded
        } catch {
            guard !Task.isCancelled else { return }
            failure = featureErrorMessage(error, fallback: "The linked item changed or could not be opened.")
        }
    }

    @ViewBuilder
    private func sourceBody(_ content: TodoSourceContent) -> some View {
        switch content {
        case let .property(property):
            PropertyFactsView(
                property: property, workModel: context.workModel,
                roomPlanUploader: context.properties as? any RoomPlanEvidenceUploading
            )
        case let .person(detail): PartyFactsView(detail: detail)
        case let .calendar(event): TodoLinkedEventView(event: event)
        case let .message(message):
            ScrollView { TimelineItemView(item: message).padding(OfficeTheme.pageMargin) }
                .navigationTitle("Linked message")
        case let .email(detail):
            SharedMailboxReader(detail: detail).navigationTitle("Linked email")
        case let .file(presentation):
            DocumentPresentationView(presentation: presentation).navigationTitle(presentation.filename)
        case let .ownedRecord(detail):
            TodoOwnedRecordView(detail: detail, properties: context.properties, workModel: context.workModel)
        }
    }
}

private struct TodoOwnedRecordView: View {
    let detail: TodoOwnedSourceDetail
    let properties: (any PropertyServing)?
    let workModel: WorkModel?

    var body: some View {
        switch detail {
        case let .work(record):
            List {
                Section {
                    Text(record.title).font(.headline)
                    workFields(record)
                }
                propertyLink(record.propertyId)
            }
            .officeList()
            .navigationTitle(record.kind == "enquiry" ? "Linked enquiry" : "Linked CRM task")
        }
    }

    private func workFields(_ record: TodoLinkedWorkRecord) -> some View {
        let fields = [
            ("status", "Status"), ("dueDate", "Due date"), ("dueAt", "Due at"),
            ("description", "Description"), ("notes", "Notes"), ("message", "Message"),
        ]
        return ForEach(fields, id: \.0) { key, label in
            if let value = record.data[key], !value.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(label).font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                    Text(key == "status" ? value.replacingOccurrences(of: "_", with: " ") : value)
                        .textSelection(.enabled)
                }
            }
        }
    }

    @ViewBuilder
    private func propertyLink(_ id: String) -> some View {
        if let properties {
            Section {
                NavigationLink("Open property") {
                    PropertyDetailView(
                        model: PropertyDetailModel(id: id, repository: properties),
                        workModel: workModel,
                        roomPlanUploader: properties as? any RoomPlanEvidenceUploading
                    )
                }
            }
        }
    }
}

private struct TodoLinkedEventView: View {
    let event: OfficeCalendarEvent

    var body: some View {
        List {
            Section("Calendar event") {
                Text(event.title).font(.headline)
                if let interval = event.interval(in: .current) {
                    if event.allDay {
                        Label("All day", systemImage: "calendar")
                        LabeledContent("Starts", value: interval.start.formatted(date: .long, time: .omitted))
                        let lastDay = interval.end.addingTimeInterval(-1)
                        if !Calendar.current.isDate(interval.start, inSameDayAs: lastDay) {
                            LabeledContent("Last day", value: lastDay.formatted(date: .long, time: .omitted))
                        }
                    } else {
                        LabeledContent("Starts", value: interval.start.formatted(date: .long, time: .shortened))
                        LabeledContent("Ends", value: interval.end.formatted(date: .long, time: .shortened))
                    }
                }
                if let location = event.location { LabeledContent("Location", value: location) }
                if let notes = event.notes { Text(notes).textSelection(.enabled) }
            }
        }
        .officeList()
        .navigationTitle("Linked event")
    }
}

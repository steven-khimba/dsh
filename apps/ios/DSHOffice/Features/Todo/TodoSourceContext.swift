import Foundation

protocol TodoSourceServing: Sendable {
    func source(task: TodoTask, index: Int) async throws -> TodoSource
}

struct TodoSourceResponse: Decodable {
    let source: TodoSource
}

enum TodoSourceError: Error {
    case invalidReference
    case unavailable
}

enum TodoSourceTarget {
    case property(String)
    case person(String)
    case calendar(String)
    case message(conversationID: String, sequence: Int)
    case email(mailboxID: String, messageID: String)
    case file(UUID)
    case crmDocument(String)
    case ownedRecord(TodoSource)

    init?(source: TodoSource) {
        switch source.type {
        case "property": self = .property(source.id)
        case "person": self = .person(source.id)
        case "calendar": self = .calendar(source.id)
        case "message":
            guard let parent = source.parentId, !parent.isEmpty, let sequence = Int(source.id),
                  sequence >= 0, sequence < 50_000, String(sequence) == source.id else { return nil }
            self = .message(conversationID: parent, sequence: sequence)
        case "email":
            guard let parent = source.parentId, parent.hasPrefix("shared:"), parent.count > "shared:".count else {
                return nil
            }
            self = .email(mailboxID: String(parent.dropFirst("shared:".count)), messageID: source.id)
        case "file":
            if let parent = source.parentId, parent.hasPrefix("crm:") {
                guard parent.count > "crm:".count else { return nil }
                self = .crmDocument(source.id)
            } else if let id = UUID(uuidString: source.id) {
                self = .file(id)
            } else { return nil }
        case "enquiry", "crm_task": self = .ownedRecord(source)
        default: return nil
        }
    }
}

enum TodoSourceContent {
    case property(PropertyRecord)
    case person(PartyDetailResult)
    case calendar(OfficeCalendarEvent)
    case message(ConversationTimelineItem)
    case email(SharedMailboxMessageDetail)
    case file(DocumentPresentation)
    case ownedRecord(TodoOwnedSourceDetail)
}

struct TodoSourceContext {
    var properties: (any PropertyServing)?
    var people: (any PeopleServing)?
    var calendar: (any CalendarServing)?
    var conversations: (any ConversationHistoryServing)?
    var email: (any SharedEmailServing)?
    var files: (any WorkspaceFileServing)?
    var workModel: WorkModel?

    func supports(_ source: TodoSource, through owner: any TodoSourceServing) -> Bool {
        switch TodoSourceTarget(source: source) {
        case .property: properties != nil
        case .person: people != nil
        case .calendar: calendar != nil
        case .message: conversations != nil
        case .email: email != nil
        case .file: files != nil
        case .crmDocument: files is any CRMDocumentPreviewServing
        case .ownedRecord: owner is any TodoOwnedSourceServing
        case nil: false
        }
    }

    func open(task: TodoTask, index: Int, through owner: any TodoSourceServing) async throws -> TodoSourceContent {
        let source = try await owner.source(task: task, index: index)
        guard task.sources.indices.contains(index), source == task.sources[index],
              let target = TodoSourceTarget(source: source) else { throw TodoSourceError.invalidReference }
        try Task.checkCancellation()
        let content = try await load(target, task: task, index: index, through: owner)
        do {
            guard try await owner.source(task: task, index: index) == source else {
                throw TodoSourceError.invalidReference
            }
            try Task.checkCancellation()
            return content
        } catch {
            await release(content)
            throw error
        }
    }

    func release(_ content: TodoSourceContent) async {
        if case let .file(presentation) = content { await files?.close(presentation) }
    }

    private func load(
        _ target: TodoSourceTarget, task: TodoTask, index: Int, through owner: any TodoSourceServing
    ) async throws -> TodoSourceContent {
        switch target {
        case let .property(id):
            if let properties { return .property(try await properties.detail(id: id)) }
        case let .person(id):
            if let people { return .person(try await people.detail(id: id)) }
        case let .calendar(id):
            if let calendar { return .calendar(try await calendar.event(id: id)) }
        case let .message(conversationID, sequence):
            if let conversations {
                return try await linkedMessage(conversations, conversationID: conversationID, sequence: sequence)
            }
        case let .email(mailboxID, messageID):
            if let email { return .email(try await email.message(mailboxId: mailboxID, messageId: messageID)) }
        case let .file(id):
            if let files {
                let file = try await files.file(id: id)
                return .file(try await files.presentation(for: file))
            }
        case let .crmDocument(id):
            if let renderer = files as? any CRMDocumentPreviewServing {
                return .file(try await renderer.crmPresentation(documentID: id))
            }
        case let .ownedRecord(source):
            if let reader = owner as? any TodoOwnedSourceServing {
                let record = try await reader.sourceDetail(task: task, index: index)
                guard record.matches(source) else { throw TodoSourceError.invalidReference }
                return .ownedRecord(record)
            }
        }
        throw TodoSourceError.unavailable
    }

    private func linkedMessage(
        _ owner: any ConversationHistoryServing, conversationID: String, sequence: Int
    ) async throws -> TodoSourceContent {
        let page = try await owner.history(conversationId: conversationID, before: sequence + 1)
        guard page.conversationId == conversationID, let message = page.items.first(where: {
            if case .message = $0 { return $0.sequence == sequence }
            return false
        }) else { throw TodoSourceError.unavailable }
        return .message(message)
    }
}

extension TodoSource {
    var label: String {
        switch type {
        case "property": "Property"
        case "person": "Contact"
        case "calendar": "Calendar event"
        case "message": "Conversation message"
        case "email": "Email"
        case "file": "File"
        case "marketing": "Marketing campaign"
        case "enquiry": "Enquiry"
        case "crm_task": "CRM task"
        default: "Linked item"
        }
    }
}

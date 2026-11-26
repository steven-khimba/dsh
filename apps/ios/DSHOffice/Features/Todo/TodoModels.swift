import Foundation

enum TodoStatus: String, Codable, CaseIterable, Identifiable {
    case todo
    case inProgress = "in_progress"
    case waiting
    case done
    var id: Self {
        self
    }

    var label: String {
        switch self {
        case .todo: "To do"; case .inProgress: "In progress"; case .waiting: "Waiting"; case .done: "Done"
        }
    }
}

enum TodoPriority: String, Codable, CaseIterable, Identifiable {
    case low
    case normal
    case high
    var id: Self {
        self
    }
}

struct TodoChecklistItem: Codable, Identifiable, Equatable {
    let id: String
    var title: String
    var done: Bool
}

struct TodoSource: Codable, Equatable {
    let type: String
    let id: String
    let parentId: String?
}

struct TodoTask: Codable, Identifiable, Equatable {
    let id: String
    let title: String
    let notes: String
    let dueDate: String?
    let priority: TodoPriority
    let status: TodoStatus
    let checklist: [TodoChecklistItem]
    let sources: [TodoSource]
    let conversations: [String]
    let archived: Bool
    let revision: Int
    let createdAt: String
    let updatedAt: String
}

enum TodoViewPreference: String, Codable, CaseIterable, Identifiable {
    case board
    case list
    var id: Self {
        self
    }
}

struct TodoPreferences: Codable, Equatable {
    let proactive: Bool
    let view: TodoViewPreference
    let timeZone: String
}

struct TodoPage: Decodable {
    let tasks: [TodoTask]
    let boardRevision: Int
    let nextCursor: String?
}

struct TodoFilters: Equatable {
    var query = ""
    var status: TodoStatus?
    var priority: TodoPriority?
    var dueOn: String?

    var active: Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines)
            .isEmpty || status != nil || priority != nil || dueOn != nil
    }
}

struct TodoEditableFields: Codable, Equatable {
    let title: String
    let notes: String
    let dueDate: String?
    let priority: TodoPriority
    let status: TodoStatus
    let checklist: [TodoChecklistItem]
}

enum TodoBoardAction: String, Codable, Sendable {
    case archive
    case restore
    case delete
    case move

    var label: String {
        switch self {
        case .archive: "Archive"
        case .restore: "Restore"
        case .delete: "Delete"
        case .move: "Move"
        }
    }
}

enum TodoMoveDirection {
    case earlier
    case later
}

enum TodoBoardPosition: Equatable, Sendable {
    case before(String)
    case end(TodoStatus)
}

struct TodoMoveRequest: Encodable, Equatable, Sendable {
    let expectedRevision: Int
    let expectedBoardRevision: Int
    let status: TodoStatus
    let beforeId: String?

    private enum CodingKeys: String, CodingKey {
        case expectedRevision, expectedBoardRevision, status, beforeId
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(expectedRevision, forKey: .expectedRevision)
        try values.encode(expectedBoardRevision, forKey: .expectedBoardRevision)
        try values.encode(status, forKey: .status)
        try values.encode(beforeId, forKey: .beforeId)
    }
}

struct PendingTodoBoardChange: Equatable, Identifiable {
    let requestID: UUID
    let taskID: String
    let title: String
    let action: TodoBoardAction
    let retryable: Bool

    var id: UUID { requestID }
}

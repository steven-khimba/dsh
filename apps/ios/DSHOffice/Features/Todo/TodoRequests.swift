import Foundation

struct TodoPreferenceChange: Encodable {
    let view: TodoViewPreference
}

struct TodoUpdateRequest: Codable {
    let expectedRevision: Int
    let title: String
    let notes: String
    let dueDate: String?
    let priority: TodoPriority
    let status: TodoStatus
    let checklist: [TodoChecklistItem]

    init(expectedRevision: Int, fields: TodoEditableFields) {
        self.expectedRevision = expectedRevision
        title = fields.title
        notes = fields.notes
        dueDate = fields.dueDate
        priority = fields.priority
        status = fields.status
        checklist = fields.checklist
    }

    var fields: TodoEditableFields {
        TodoEditableFields(
            title: title,
            notes: notes,
            dueDate: dueDate,
            priority: priority,
            status: status,
            checklist: checklist
        )
    }
}

struct TodoTaskResponse: Decodable {
    let task: TodoTask
    let boardRevision: Int
}

struct TodoLifecycleRequest: Encodable {
    let expectedRevision: Int
    let archived: Bool?
}

struct TodoBoardChangePayload: Codable {
    let action: TodoBoardAction
    let title: String
    let body: Data
}

struct TodoBoardChangeResponse: Decodable {
    let task: TodoTask?
    let boardRevision: Int
}

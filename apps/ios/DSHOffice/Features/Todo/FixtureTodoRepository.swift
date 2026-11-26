#if DEBUG
import Foundation

actor FixtureTodoRepository: TodoServing {
    private var tasks: [TodoTask]
    private var preferredView = TodoViewPreference.list

    init() {
        tasks = [FixtureTodoRepository.makeTask(id: "fixture-todo", title: "Confirm Saturday viewing")]
    }

    func source(task: TodoTask, index: Int) async throws -> TodoSource {
        guard task.sources.indices.contains(index) else { throw TodoSourceError.invalidReference }
        return task.sources[index]
    }

    func list(archived: Bool, cursor _: String?, filters: TodoFilters) async throws -> TodoPage {
        let query = filters.query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let visible = tasks.filter { task in
            task.archived == archived && (query.isEmpty || task.title.lowercased().contains(query))
                && (filters.status == nil || task.status == filters.status)
                && (filters.priority == nil || task.priority == filters.priority)
        }
        return TodoPage(tasks: visible, boardRevision: 1, nextCursor: nil)
    }

    func preferences() async throws -> TodoPreferences {
        TodoPreferences(proactive: false, view: preferredView, timeZone: "Europe/Dublin")
    }

    func setViewPreference(_ view: TodoViewPreference) async throws -> TodoPreferences {
        preferredView = view
        return try await preferences()
    }

    func pendingCreate() async throws -> PendingTodoCreate? { nil }

    func create(title: String) async throws -> TodoTask {
        let task = FixtureTodoRepository.makeTask(id: "created-todo", title: title)
        tasks.append(task)
        return task
    }

    func retryCreate(_ pending: PendingTodoCreate) async throws -> TodoTask {
        try await create(title: pending.title)
    }

    func discardPendingCreate(_: PendingTodoCreate) async throws {}

    func update(task: TodoTask, fields: TodoEditableFields) async throws -> TodoTask {
        let value = TodoTask(
            id: task.id, title: fields.title, notes: fields.notes, dueDate: fields.dueDate,
            priority: fields.priority, status: fields.status, checklist: fields.checklist,
            sources: task.sources, conversations: task.conversations, archived: task.archived,
            revision: task.revision + 1, createdAt: task.createdAt, updatedAt: task.updatedAt
        )
        tasks.removeAll { $0.id == task.id }
        tasks.append(value)
        return value
    }

    func pendingUpdate(taskID _: String) async throws -> PendingTodoUpdate? { nil }
    func retryUpdate(_ pending: PendingTodoUpdate) async throws -> TodoTask {
        guard let task = tasks.first(where: { $0.id == pending.taskID }) else {
            throw APIClientError.invalidResponseBody
        }
        return try await update(task: task, fields: pending.fields)
    }
    func discardPendingUpdate(_: PendingTodoUpdate) async throws {}
    func pendingBoardChanges() async throws -> [PendingTodoBoardChange] { [] }

    func changeLifecycle(task: TodoTask, action: TodoBoardAction) async throws {
        switch action {
        case .delete:
            tasks.removeAll { $0.id == task.id }
        case .archive:
            guard let index = tasks.firstIndex(where: { $0.id == task.id }) else { return }
            tasks[index] = FixtureTodoRepository.makeTask(id: task.id, title: task.title, archived: true)
        case .restore:
            guard let index = tasks.firstIndex(where: { $0.id == task.id }) else { return }
            tasks[index] = FixtureTodoRepository.makeTask(id: task.id, title: task.title)
        case .move:
            throw TodoMutationError.invalidLifecycleAction
        }
    }

    func move(task _: TodoTask, request _: TodoMoveRequest) async throws {}
    func retryBoardChange(_: PendingTodoBoardChange) async throws {}
    func discardPendingBoardChange(_: PendingTodoBoardChange) async throws {}

    private static func makeTask(id: String, title: String, archived: Bool = false) -> TodoTask {
        TodoTask(
            id: id, title: title, notes: "Call the applicant after the viewing.", dueDate: nil,
            priority: .high, status: .todo, checklist: [], sources: [], conversations: [],
            archived: archived, revision: 1, createdAt: "2026-11-26T09:00:00.000Z",
            updatedAt: "2026-11-26T09:00:00.000Z"
        )
    }
}
#endif

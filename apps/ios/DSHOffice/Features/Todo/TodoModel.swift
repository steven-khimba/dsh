import Foundation
import Observation

@MainActor
@Observable
final class TodoModel {
    let service: any TodoServing
    let assistantChangesService: (any TodoAssistantChangesServing)?
    let conversationLaunchService: (any TodoConversationLaunching)?

    private(set) var tasks: [TodoTask] = []
    private(set) var boardRevision = 0
    private(set) var nextCursor: String?
    private(set) var preferences = TodoPreferences(proactive: false, view: .list, timeZone: "Europe/Dublin")
    private(set) var loading = false
    private(set) var loadingMore = false
    private(set) var errorMessage: String?
    var archived = false
    var filters = TodoFilters()
    var selectedTask: TodoTask? {
        didSet { if selectedTask == nil { pendingUpdate = nil } }
    }
    var newTitle = "" {
        didSet { if newTitle != oldValue, !creating { createError = nil } }
    }
    private(set) var createError: String?
    private(set) var pendingCreate: PendingTodoCreate?
    private(set) var createRecoveryError: String?
    private(set) var creating = false
    private(set) var pendingUpdate: PendingTodoUpdate?
    private(set) var saving = false
    private(set) var pendingBoardChanges: [PendingTodoBoardChange] = []
    private(set) var boardChangeError: String?
    var assistantChanges: [TodoAssistantChange] = []
    var assistantChangesNextCursor: String?
    var loadingAssistantChanges = false
    var loadingMoreAssistantChanges = false
    var assistantChangesError: String?
    var pendingAssistantUndos: [PendingTodoAssistantUndo] = []
    var assistantUndoError: String?
    var assistantUndoStatus: String?
    var changingAssistantReceiptID: String?
    var pendingConversationLaunches: [PendingTodoConversationLaunch] = []
    var launchingConversationTaskID: String?
    var conversationLaunchError: String?
    var conversationLaunchRecoveryError: String?
    private var listGeneration = 0
    private var openGeneration = 0
    private var createRecoveryGeneration = 0
    var assistantChangesGeneration = 0
    var conversationLaunchRecoveryGeneration = 0
    private var hasUnfilteredBoard = false
    let dragScope = UUID()

    init(
        service: any TodoServing,
        assistantChangesService: (any TodoAssistantChangesServing)? = nil,
        conversationLaunchService: (any TodoConversationLaunching)? = nil
    ) {
        self.service = service
        self.assistantChangesService = assistantChangesService
        self.conversationLaunchService = conversationLaunchService
    }

    var columns: [(TodoStatus, [TodoTask])] {
        TodoStatus.allCases.map { status in (status, tasks.filter { $0.status == status }) }
    }

    var canReorder: Bool {
        hasUnfilteredBoard && !archived && !filters.active && !loading && !loadingMore && !saving && !creating
    }

    func load() async {
        let generation = beginListLoad()
        defer { if listGeneration == generation { loading = false } }
        await refreshCreateRecovery()
        await refreshConversationLaunchRecovery()
        do {
            let pending = try await service.pendingBoardChanges()
            guard listGeneration == generation else { return }
            pendingBoardChanges = pending
        } catch {
            guard listGeneration == generation else { return }
            boardChangeError = "To-Do recovery could not be loaded."
        }
        do {
            let unfilteredBoard = !archived && !filters.active
            async let storedPreferences = service.preferences()
            async let firstPage = service.list(archived: archived, cursor: nil, filters: filters)
            let (loadedPreferences, page) = try await (storedPreferences, firstPage)
            guard listGeneration == generation else { return }
            preferences = loadedPreferences
            apply(page, append: false)
            hasUnfilteredBoard = unfilteredBoard
        } catch {
            guard listGeneration == generation else { return }
            errorMessage = todoErrorMessage(error)
        }
    }

    func refreshCreateRecovery() async {
        guard !creating else { return }
        createRecoveryGeneration += 1
        await readCreateRecovery(generation: createRecoveryGeneration)
    }

    private func readCreateRecovery(generation: Int) async {
        do {
            let pending = try await service.pendingCreate()
            guard generation == createRecoveryGeneration, !Task.isCancelled else { return }
            pendingCreate = pending
            createRecoveryError = nil
        } catch {
            guard generation == createRecoveryGeneration, !Task.isCancelled else { return }
            createRecoveryError = "To-Do create recovery could not be checked."
        }
    }

    func refreshList() async {
        let generation = beginListLoad()
        defer { if listGeneration == generation { loading = false } }
        do {
            let unfilteredBoard = !archived && !filters.active
            let page = try await service.list(archived: archived, cursor: nil, filters: filters)
            guard listGeneration == generation else { return }
            apply(page, append: false)
            hasUnfilteredBoard = unfilteredBoard
        } catch {
            guard listGeneration == generation else { return }
            errorMessage = todoErrorMessage(error)
        }
    }

}

extension TodoModel {

    func loadMore() async {
        guard let cursor = nextCursor, !loadingMore, !loading else { return }
        let generation = listGeneration
        loadingMore = true
        errorMessage = nil
        defer { if listGeneration == generation { loadingMore = false } }
        do {
            let page = try await service.list(archived: archived, cursor: cursor, filters: filters)
            guard listGeneration == generation else { return }
            apply(page, append: true)
        } catch {
            guard listGeneration == generation else { return }
            if case let APIClientError.server(_, envelope) = error, envelope.code == "pagination_stale" {
                await refreshList()
            } else { errorMessage = todoErrorMessage(error) }
        }
    }

    func showArchived(_ value: Bool) async {
        archived = value
        selectedTask = nil
        await refreshList()
    }

    func applyFilters() async {
        selectedTask = nil
        await refreshList()
    }

    func setView(_ view: TodoViewPreference) async {
        guard preferences.view != view else { return }
        errorMessage = nil
        do { preferences = try await service.setViewPreference(view) }
        catch { errorMessage = todoErrorMessage(error) }
    }

    func open(_ task: TodoTask) async {
        guard !saving, !loading else { return }
        openGeneration += 1
        let request = openGeneration
        let currentList = listGeneration
        boardChangeError = nil
        let pending = try? await service.pendingUpdate(taskID: task.id)
        guard openGeneration == request, listGeneration == currentList, !Task.isCancelled else { return }
        pendingUpdate = pending
        selectedTask = task
    }

    func create() async {
        let draft = newTitle
        if await create(reviewedTitle: draft), newTitle == draft { newTitle = "" }
    }

    func create(reviewedTitle: String) async -> Bool {
        guard canStartCreate else { return false }
        let title = reviewedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return false }
        if title.utf16.count > Self.maximumCreateTitleLength {
            createError = Self.createTitleLengthMessage
            return false
        }
        beginCreateChange()
        defer { creating = false }
        do {
            let task = try await service.create(title: title)
            tasks.append(task)
            pendingCreate = nil
            await refreshList()
            return true
        } catch {
            await readCreateRecovery(generation: createRecoveryGeneration)
            createError = todoMutationMessage(error)
            return false
        }
    }

    func retryCreate() async {
        guard let pendingCreate, pendingCreate.retryable, !creating, !saving else { return }
        beginCreateChange()
        defer { creating = false }
        do {
            let task = try await service.retryCreate(pendingCreate)
            if !tasks.contains(where: { $0.id == task.id }) { tasks.append(task) }
            self.pendingCreate = nil
            if newTitle.trimmingCharacters(in: .whitespacesAndNewlines) == pendingCreate.title {
                newTitle = ""
            }
            await refreshList()
        } catch {
            await readCreateRecovery(generation: createRecoveryGeneration)
            createError = todoMutationMessage(error)
        }
    }

    func discardPendingCreate() async {
        guard !creating, let pendingCreate else { return }
        beginCreateChange()
        defer { creating = false }
        do {
            try await service.discardPendingCreate(pendingCreate)
            self.pendingCreate = nil
        } catch {
            createError = todoErrorMessage(error)
        }
    }

    private func beginCreateChange() {
        createRecoveryGeneration += 1
        createRecoveryError = nil
        creating = true
        createError = nil
    }

    static let maximumCreateTitleLength = 200
    static let createTitleLengthMessage = "Use a to-do title of 200 characters or fewer."

    private var canStartCreate: Bool {
        !creating && !saving && pendingCreate == nil && createRecoveryError == nil
    }

    func canCreate(title: String) -> Bool {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return canStartCreate && !cleanTitle.isEmpty && cleanTitle.utf16.count <= Self.maximumCreateTitleLength
    }

    static func isCreateTitleTooLong(_ title: String) -> Bool {
        title.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > maximumCreateTitleLength
    }

    func update(_ task: TodoTask, fields: TodoEditableFields) async -> Bool {
        guard !saving, !creating, pendingUpdate == nil else { return false }
        saving = true
        errorMessage = nil
        defer { saving = false }
        do {
            let updated = try await service.update(task: task, fields: fields)
            replace(updated)
            if selectedTask?.id == task.id { selectedTask = updated }
            await refreshList()
            return true
        } catch {
            let pending = try? await service.pendingUpdate(taskID: task.id)
            if selectedTask?.id == task.id { pendingUpdate = pending }
            errorMessage = todoMutationMessage(error)
            return false
        }
    }

    func retryUpdate() async -> Bool {
        guard let pendingUpdate, pendingUpdate.retryable, !saving, !creating else { return false }
        saving = true
        errorMessage = nil
        defer { saving = false }
        do {
            let updated = try await service.retryUpdate(pendingUpdate)
            replace(updated)
            if selectedTask?.id == updated.id { selectedTask = updated }
            self.pendingUpdate = nil
            await refreshList()
            return true
        } catch {
            errorMessage = todoMutationMessage(error)
            return false
        }
    }

    func discardPendingUpdate() async {
        guard let pendingUpdate else { return }
        do { try await service.discardPendingUpdate(pendingUpdate); self.pendingUpdate = nil }
        catch { errorMessage = todoErrorMessage(error) }
    }

    func changeLifecycle(_ task: TodoTask, action: TodoBoardAction) async {
        guard pendingUpdate == nil, !pendingBoardChanges.contains(where: { $0.taskID == task.id }) else { return }
        await performBoardChange(taskID: task.id) { try await service.changeLifecycle(task: task, action: action) }
    }

    func retryBoardChange(_ pending: PendingTodoBoardChange) async {
        guard pending.retryable else { return }
        await performBoardChange(taskID: pending.taskID, removeFromList: pending.action != .move) {
            try await service.retryBoardChange(pending)
        }
    }

    func discardBoardChange(_ pending: PendingTodoBoardChange) async {
        guard !saving else { return }
        saving = true
        boardChangeError = nil
        defer { saving = false }
        do {
            try await service.discardPendingBoardChange(pending)
            pendingBoardChanges.removeAll { $0.id == pending.id }
            await refreshList()
        } catch {
            boardChangeError = todoErrorMessage(error, fallback: "The change could not be removed from recovery.")
        }
    }

    private func performBoardChange(
        taskID: String,
        removeFromList: Bool = true,
        operation: () async throws -> Void
    ) async {
        guard !saving, !creating else { return }
        saving = true
        boardChangeError = nil
        defer { saving = false }
        do {
            try await operation()
            pendingBoardChanges.removeAll { $0.taskID == taskID }
            if removeFromList { tasks.removeAll { $0.id == taskID } }
            if selectedTask?.id == taskID { selectedTask = nil }
            await refreshList()
        } catch {
            if let pending = try? await service.pendingBoardChanges() { pendingBoardChanges = pending }
            boardChangeError = boardChangeMessage(error)
            if case let APIClientError.server(_, envelope) = error, envelope.code == "revision_conflict" {
                await refreshList()
            } else if error as? TodoMutationError == .uncertain {
                await refreshList()
            }
        }
    }

    private func boardChangeMessage(_ error: Error) -> String {
        switch error {
        case TodoMutationError.uncertain:
            "The change could not be confirmed. Review the task before retrying the same change."
        case TodoMutationError.earlierUpdateNeedsReview:
            "Review the earlier change to this to-do first."
        case TodoMutationError.retryWindowExpired:
            "This change can no longer be retried safely. Review your to-dos."
        case TodoMutationError.invalidLifecycleAction:
            "The action does not apply to this to-do. Refresh the list and try again."
        case TodoMutationError.invalidMove:
            "This to-do could not be moved. Refresh the board and try again."
        default:
            todoErrorMessage(error, fallback: "The to-do could not be changed. Try again.")
        }
    }

    private func beginListLoad() -> Int {
        listGeneration += 1
        hasUnfilteredBoard = false
        loading = true
        loadingMore = false
        errorMessage = nil
        return listGeneration
    }

    private func apply(_ page: TodoPage, append: Bool) {
        boardRevision = page.boardRevision
        nextCursor = page.nextCursor
        if append {
            let known = Set(tasks.map(\.id))
            tasks.append(contentsOf: page.tasks.filter { !known.contains($0.id) })
        } else { tasks = page.tasks }
    }

    private func replace(_ task: TodoTask) {
        tasks.removeAll { $0.id == task.id }
        tasks.append(task)
    }

    func todoErrorMessage(
        _ error: Error, fallback: String = "To-Do could not be loaded. Try again."
    ) -> String {
        if case let APIClientError.server(_, envelope) = error { return envelope.message }
        return fallback
    }

    func todoMutationMessage(_ error: Error) -> String {
        switch error {
        case TodoMutationError.earlierCreateNeedsReview:
            "Review the earlier to-do before creating another."
        case TodoMutationError.earlierUpdateNeedsReview:
            "Review the earlier change to this to-do first."
        case TodoMutationError.retryWindowExpired:
            "The earlier create can no longer be retried safely. Refresh and review your to-dos."
        case TodoMutationError.uncertain:
            "The create could not be confirmed. Retry the same to-do after checking the list."
        default:
            todoErrorMessage(error)
        }
    }
}

extension TodoModel {
    func position(for task: TodoTask, direction: TodoMoveDirection) -> TodoBoardPosition? {
        guard canReorder, !task.archived else { return nil }
        let siblings = tasks.filter { $0.status == task.status }
        guard let index = siblings.firstIndex(where: { $0.id == task.id && $0.revision == task.revision }) else {
            return nil
        }
        switch direction {
        case .earlier:
            return index > 0 ? .before(siblings[index - 1].id) : nil
        case .later:
            guard index + 1 < siblings.count else { return nil }
            if index + 2 < siblings.count { return .before(siblings[index + 2].id) }
            return nextCursor == nil ? .end(task.status) : nil
        }
    }

    func move(_ task: TodoTask, to position: TodoBoardPosition, fromBoard revision: Int) async {
        guard canReorder, !task.archived,
              !pendingBoardChanges.contains(where: { $0.taskID == task.id }) else { return }
        guard revision == boardRevision,
              tasks.contains(where: { $0.id == task.id && $0.revision == task.revision }) else {
            boardChangeError = "The board changed. Review its current order and try again."
            return
        }
        guard let request = moveRequest(task: task, position: position) else { return }
        await performBoardChange(taskID: task.id, removeFromList: false) {
            try await service.move(task: task, request: request)
        }
    }

    private func moveRequest(task: TodoTask, position: TodoBoardPosition) -> TodoMoveRequest? {
        switch position {
        case let .before(id):
            guard id != task.id, let target = tasks.first(where: { $0.id == id }) else { return nil }
            return TodoMoveRequest(
                expectedRevision: task.revision, expectedBoardRevision: boardRevision,
                status: target.status, beforeId: id
            )
        case let .end(status):
            return TodoMoveRequest(
                expectedRevision: task.revision, expectedBoardRevision: boardRevision,
                status: status, beforeId: nil
            )
        }
    }
}

@testable import DSHOffice
import Foundation
import XCTest

@MainActor
final class TodoModelTests: XCTestCase {
    func testLoadsPersistedPreferenceAndPaginatesWithinFilterScope() async {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        await model.load()
        XCTAssertEqual(model.preferences.view, .board)
        XCTAssertEqual(model.tasks.map(\.id), ["one"])
        await model.loadMore()
        XCTAssertEqual(model.tasks.map(\.id), ["one", "two"])
        XCTAssertNil(model.nextCursor)
        let cursors = await service.cursors
        XCTAssertEqual(cursors, [nil, "next"])
    }

    func testChangingArchiveAndFiltersRestartsPagination() async {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        await model.load()
        model.filters.status = .waiting
        await model.applyFilters()
        await model.showArchived(true)
        let requests = await service.requests
        XCTAssertEqual(requests.suffix(2), [
            TodoRequest(archived: false, cursor: nil, status: .waiting),
            TodoRequest(archived: true, cursor: nil, status: .waiting),
        ])
    }

    func testPersistsViewThroughOwnerBeforeChangingLocalState() async {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        await model.load()
        await model.setView(.list)
        XCTAssertEqual(model.preferences.view, .list)
        let savedViews = await service.savedViews
        XCTAssertEqual(savedViews, [.list])
    }

    func testArchiveRestoreAndDeleteRefreshTheirAuthoritativeLists() async throws {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        await model.load()
        let active = try XCTUnwrap(model.tasks.first)
        await model.open(active)
        await model.changeLifecycle(active, action: .archive)
        XCTAssertNil(model.selectedTask)
        XCTAssertTrue(model.tasks.isEmpty)

        await model.showArchived(true)
        let archived = try XCTUnwrap(model.tasks.first)
        XCTAssertTrue(archived.archived)
        await model.changeLifecycle(archived, action: .restore)
        XCTAssertTrue(model.tasks.isEmpty)

        await model.showArchived(false)
        let restored = try XCTUnwrap(model.tasks.first)
        XCTAssertFalse(restored.archived)
        await model.changeLifecycle(restored, action: .archive)
        await model.showArchived(true)
        let rearchived = try XCTUnwrap(model.tasks.first)
        await model.changeLifecycle(rearchived, action: .delete)
        XCTAssertTrue(model.tasks.isEmpty)
    }

    func testReportsJournalledChangesEvenWhenTheListCannotLoad() async {
        let service = TodoServiceFixture()
        let pending = PendingTodoBoardChange(
            requestID: UUID(), taskID: "missing", title: "Arrange viewing", action: .delete, retryable: true
        )
        await service.goOffline(with: pending)
        let model = TodoModel(service: service)
        await model.load()
        XCTAssertEqual(model.pendingBoardChanges, [pending])
        XCTAssertTrue(model.tasks.isEmpty)
        XCTAssertNotNil(model.errorMessage)
    }

    func testReportsCreateRecoveryEvenWhenTheListCannotLoad() async {
        let service = TodoServiceFixture()
        let pending = PendingTodoCreate(requestID: UUID(), title: "Call buyer", retryable: true)
        await service.goOffline(with: nil, pendingCreate: pending)
        let model = TodoModel(service: service)

        await model.load()

        XCTAssertEqual(model.pendingCreate, pending)
        XCTAssertNil(model.createRecoveryError)
        XCTAssertNotNil(model.errorMessage)
    }

    func testCreateRejectsTitlesBeyondOwnerLimitAndPreservesDraft() async {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        let boundary = String(repeating: "🙂", count: 100)
        model.newTitle = boundary + "a"
        await model.create()
        let rejectedTitles = await service.createdTitles
        XCTAssertTrue(rejectedTitles.isEmpty)
        XCTAssertEqual(model.newTitle, boundary + "a")
        XCTAssertEqual(model.createError, TodoModel.createTitleLengthMessage)
        XCTAssertNil(model.errorMessage)

        model.newTitle = "  " + boundary + "\n"
        await model.create()
        let acceptedTitles = await service.createdTitles
        XCTAssertEqual(acceptedTitles, [boundary])
        XCTAssertEqual(model.newTitle, "")
        XCTAssertNil(model.createError)
    }

    func testRetryingEarlierCreatePreservesDifferentDraft() async {
        let service = TodoServiceFixture()
        let pending = PendingTodoCreate(requestID: UUID(), title: "Call buyer", retryable: true)
        await service.goOffline(with: nil, pendingCreate: pending)
        let model = TodoModel(service: service)
        await model.refreshCreateRecovery()
        model.newTitle = "Review contracts"

        await model.retryCreate()

        XCTAssertNil(model.pendingCreate)
        XCTAssertEqual(model.newTitle, "Review contracts")
    }

    func testLateDetailOpenDoesNotReplaceNewerSelection() async {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        let first = todoFixture(id: "first", status: .todo, archived: false)
        let second = todoFixture(id: "second", status: .todo, archived: false)
        await service.delayDetail(taskID: first.id)

        let firstOpen = Task { await model.open(first) }
        await service.waitForDetailRequest()
        await model.open(second)
        await service.finishDetail()
        await firstOpen.value

        XCTAssertEqual(model.selectedTask?.id, second.id)
    }

    func testChangingListScopeInvalidatesPendingDetailOpen() async {
        let service = TodoServiceFixture()
        let model = TodoModel(service: service)
        let task = todoFixture(id: "first", status: .todo, archived: false)
        await service.delayDetail(taskID: task.id)

        let opening = Task { await model.open(task) }
        await service.waitForDetailRequest()
        await model.showArchived(true)
        await service.finishDetail()
        await opening.value

        XCTAssertNil(model.selectedTask)
    }

    func testDelayedRecoveryReadDoesNotRestoreDiscardedCreate() async {
        let service = TodoServiceFixture()
        let pending = PendingTodoCreate(requestID: UUID(), title: "Call buyer", retryable: true)
        await service.goOffline(with: nil, pendingCreate: pending)
        let model = TodoModel(service: service)
        await model.refreshCreateRecovery()
        await service.delayCreateRecovery()

        let reading = Task { await model.refreshCreateRecovery() }
        await service.waitForCreateRecoveryRequest()
        await model.discardPendingCreate()
        await service.finishCreateRecovery()
        await reading.value

        XCTAssertNil(model.pendingCreate)
        XCTAssertFalse(model.creating)
    }

    func testReorderingUsesKnownNeighboursAndCurrentBoardRevision() async throws {
        let service = TodoServiceFixture()
        await service.usePagedBoard([
            todoFixture(id: "one", status: .todo, archived: false),
            todoFixture(id: "two", status: .todo, archived: false),
            todoFixture(id: "three", status: .todo, archived: false),
            todoFixture(id: "four", status: .waiting, archived: false),
        ])
        let model = TodoModel(service: service)
        await model.load()
        let first = try XCTUnwrap(model.tasks.first)
        XCTAssertNil(model.position(for: first, direction: .later))
        await model.loadMore()
        XCTAssertEqual(model.position(for: first, direction: .later), .before("three"))

        await model.move(first, to: .before("four"), fromBoard: 3)
        let staleRequests = await service.moves
        XCTAssertTrue(staleRequests.isEmpty)
        XCTAssertNotNil(model.boardChangeError)
        await model.move(first, to: .before("four"), fromBoard: 4)
        let requests = await service.moves
        XCTAssertEqual(requests, [TodoMoveRequest(
            expectedRevision: 1, expectedBoardRevision: 4, status: .waiting, beforeId: "four"
        )])

        model.filters.query = "viewing"
        XCTAssertNil(model.position(for: first, direction: .later))
        XCTAssertFalse(model.canReorder)
    }

    func testClearingFiltersRequiresAnUnfilteredBoardBeforeReordering() async {
        let model = TodoModel(service: TodoServiceFixture())
        model.filters.query = "old filter"
        await model.load()
        model.filters.query = ""
        XCTAssertFalse(model.canReorder)
        await model.applyFilters()
        XCTAssertTrue(model.canReorder)
    }
}

private struct TodoRequest: Equatable {
    let archived: Bool
    let cursor: String?
    let status: TodoStatus?
}

private actor TodoServiceFixture: TodoServing {
    func source(task: TodoTask, index: Int) async throws -> TodoSource {
        guard task.sources.indices.contains(index) else { throw TodoSourceError.invalidReference }
        return task.sources[index]
    }
    var requests: [TodoRequest] = []
    var cursors: [String?] = []
    var savedViews: [TodoViewPreference] = []
    var createdTitles: [String] = []
    var moves: [TodoMoveRequest] = []
    private var pagedBoard: [TodoTask]?
    private var archivedStates: [String: Bool] = [:]
    private var deleted: Set<String> = []
    private var offlineChange: PendingTodoBoardChange?
    private var savedPendingCreate: PendingTodoCreate?
    private var offline = false
    private let detailStarted = AsyncStream<Void>.makeStream()
    private var delayedDetailID: String?
    private var pendingDetail: CheckedContinuation<Void, Never>?
    private let createRecoveryStarted = AsyncStream<Void>.makeStream()
    private var delayedCreateRecovery = false
    private var pendingCreateRecovery: CheckedContinuation<Void, Never>?

    func list(archived: Bool, cursor: String?, filters: TodoFilters) async throws -> TodoPage {
        requests.append(TodoRequest(archived: archived, cursor: cursor, status: filters.status))
        cursors.append(cursor)
        if offline { throw URLError(.notConnectedToInternet) }
        if let pagedBoard {
            let page = cursor == nil ? Array(pagedBoard.prefix(2)) : Array(pagedBoard.dropFirst(2))
            return TodoPage(tasks: page, boardRevision: 4, nextCursor: cursor == nil ? "next" : nil)
        }
        let id = cursor == nil ? "one" : "two"
        if deleted.contains(id) || archivedStates[id].map({ $0 != archived }) == true {
            return TodoPage(tasks: [], boardRevision: 4, nextCursor: nil)
        }
        let task = todoFixture(id: id, status: filters.status ?? .todo, archived: archived)
        return TodoPage(tasks: [task], boardRevision: 4, nextCursor: cursor == nil ? "next" : nil)
    }

    func preferences() async throws -> TodoPreferences {
        TodoPreferences(proactive: true, view: .board, timeZone: "Europe/Dublin")
    }

    func setViewPreference(_ view: TodoViewPreference) async throws -> TodoPreferences {
        savedViews.append(view)
        return TodoPreferences(proactive: true, view: view, timeZone: "Europe/Dublin")
    }

    func pendingCreate() async throws -> PendingTodoCreate? {
        let pending = savedPendingCreate
        if delayedCreateRecovery {
            delayedCreateRecovery = false
            await withCheckedContinuation { continuation in
                pendingCreateRecovery = continuation
                createRecoveryStarted.continuation.yield(())
                createRecoveryStarted.continuation.finish()
            }
        }
        return pending
    }

    func delayCreateRecovery() { delayedCreateRecovery = true }

    func waitForCreateRecoveryRequest() async {
        for await _ in createRecoveryStarted.stream { return }
    }

    func finishCreateRecovery() {
        pendingCreateRecovery?.resume()
        pendingCreateRecovery = nil
    }

    func create(title: String) async throws -> TodoTask {
        createdTitles.append(title)
        return todoFixture(id: "created", status: .todo, archived: false)
    }

    func retryCreate(_: PendingTodoCreate) async throws -> TodoTask {
        todoFixture(id: "retried", status: .todo, archived: false)
    }

    func discardPendingCreate(_: PendingTodoCreate) async throws { savedPendingCreate = nil }

    func update(task: TodoTask, fields _: TodoEditableFields) async throws -> TodoTask {
        task
    }

    func pendingUpdate(taskID: String) async throws -> PendingTodoUpdate? {
        if taskID == delayedDetailID {
            await withCheckedContinuation { continuation in
                pendingDetail = continuation
                detailStarted.continuation.yield(())
                detailStarted.continuation.finish()
            }
        }
        return nil
    }

    func delayDetail(taskID: String) { delayedDetailID = taskID }

    func waitForDetailRequest() async {
        for await _ in detailStarted.stream { return }
    }

    func finishDetail() {
        pendingDetail?.resume()
        pendingDetail = nil
    }

    func retryUpdate(_ pending: PendingTodoUpdate) async throws -> TodoTask {
        todoFixture(id: pending.taskID, status: pending.fields.status, archived: false)
    }

    func discardPendingUpdate(_: PendingTodoUpdate) async throws {}

    func goOffline(with pending: PendingTodoBoardChange?, pendingCreate: PendingTodoCreate? = nil) {
        offlineChange = pending
        savedPendingCreate = pendingCreate
        offline = true
    }

    func pendingBoardChanges() async throws -> [PendingTodoBoardChange] {
        offlineChange.map { [$0] } ?? []
    }

    func changeLifecycle(task: TodoTask, action: TodoBoardAction) async throws {
        switch action {
        case .archive: archivedStates[task.id] = true
        case .restore: archivedStates[task.id] = false
        case .delete: deleted.insert(task.id)
        case .move: throw TodoMutationError.invalidLifecycleAction
        }
    }

    func usePagedBoard(_ tasks: [TodoTask]) {
        pagedBoard = tasks
    }

    func move(task _: TodoTask, request: TodoMoveRequest) async throws {
        moves.append(request)
    }

    func retryBoardChange(_: PendingTodoBoardChange) async throws {}

    func discardPendingBoardChange(_: PendingTodoBoardChange) async throws {}
}

private func todoFixture(id: String, status: TodoStatus, archived: Bool) -> TodoTask {
    TodoTask(
        id: id,
        title: "Arrange viewing",
        notes: "",
        dueDate: nil,
        priority: .normal,
        status: status,
        checklist: [],
        sources: [],
        conversations: [],
        archived: archived,
        revision: 1,
        createdAt: "2026-11-24T10:00:00.000Z",
        updatedAt: "2026-11-24T10:00:00.000Z"
    )
}

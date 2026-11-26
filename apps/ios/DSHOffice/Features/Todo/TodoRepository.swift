import Foundation

protocol TodoServing: TodoSourceServing {
    func list(archived: Bool, cursor: String?, filters: TodoFilters) async throws -> TodoPage
    func preferences() async throws -> TodoPreferences
    func setViewPreference(_ view: TodoViewPreference) async throws -> TodoPreferences
    func pendingCreate() async throws -> PendingTodoCreate?
    func create(title: String) async throws -> TodoTask
    func retryCreate(_ pending: PendingTodoCreate) async throws -> TodoTask
    func discardPendingCreate(_ pending: PendingTodoCreate) async throws
    func update(task: TodoTask, fields: TodoEditableFields) async throws -> TodoTask
    func pendingUpdate(taskID: String) async throws -> PendingTodoUpdate?
    func retryUpdate(_ pending: PendingTodoUpdate) async throws -> TodoTask
    func discardPendingUpdate(_ pending: PendingTodoUpdate) async throws
    func pendingBoardChanges() async throws -> [PendingTodoBoardChange]
    func changeLifecycle(task: TodoTask, action: TodoBoardAction) async throws
    func move(task: TodoTask, request: TodoMoveRequest) async throws
    func retryBoardChange(_ pending: PendingTodoBoardChange) async throws
    func discardPendingBoardChange(_ pending: PendingTodoBoardChange) async throws
}
struct PendingTodoCreate: Equatable {
    let requestID: UUID
    let title: String
    let retryable: Bool
}

struct PendingTodoUpdate: Equatable {
    let requestID: UUID
    let taskID: String
    let fields: TodoEditableFields
    let retryable: Bool
}

enum TodoMutationError: Error, Equatable {
    case earlierCreateNeedsReview
    case earlierUpdateNeedsReview
    case invalidLifecycleAction
    case invalidMove
    case retryWindowExpired
    case uncertain
}

actor TodoRepository: TodoServing, TodoOwnedSourceServing, TodoLinkedConversationServing, TodoMessageCapturing {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationId: String
    private let operationJournal: OperationJournal
    private let operationScope: OperationScope
    private let now: @Sendable () -> Date
    private var creatingTask = false
    private var modifyingTasks: Set<String> = []

    init(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userId: String,
        organisationId: String,
        workspaceId: String,
        operationJournal: OperationJournal,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
        self.operationJournal = operationJournal
        operationScope = OperationScope(
            userID: userId,
            organisationID: organisationId,
            workspaceID: workspaceId,
            owner: "todo",
            resourceID: "new-task"
        )
        self.now = now
    }

    func list(archived: Bool, cursor: String?, filters: TodoFilters) async throws -> TodoPage {
        var query = [URLQueryItem(name: "limit", value: "100")]
        if archived { query.append(URLQueryItem(name: "archived", value: "true")) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        let search = filters.query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !search.isEmpty { query.append(URLQueryItem(name: "q", value: search)) }
        if let status = filters.status { query.append(URLQueryItem(name: "status", value: status.rawValue)) }
        if let priority = filters.priority { query.append(URLQueryItem(name: "priority", value: priority.rawValue)) }
        if let dueOn = filters.dueOn { query.append(URLQueryItem(name: "dueOn", value: dueOn)) }
        return try await api.get(
            path: "/api/mobile/v1/todo/tasks",
            queryItems: query,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func preferences() async throws -> TodoPreferences {
        try await api.get(
            path: "/api/mobile/v1/todo/preferences",
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func source(task: TodoTask, index: Int) async throws -> TodoSource {
        let request = try sourceRequest(task: task, index: index)
        let response: TodoSourceResponse = try await api.get(
            pathSegments: request.path,
            queryItems: request.query, authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
        guard response.source == task.sources[index] else { throw TodoSourceError.invalidReference }
        return response.source
    }

    func sourceDetail(task: TodoTask, index: Int) async throws -> TodoOwnedSourceDetail {
        let request = try sourceRequest(task: task, index: index)
        return try await api.get(
            pathSegments: request.path + ["detail"],
            queryItems: request.query, authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func linkedConversations(task: TodoTask) async throws -> [ConversationSummary] {
        let response: TodoLinkedConversationResponse = try await api.get(
            pathSegments: ["api", "mobile", "v1", "todo", "tasks", task.id, "conversations"],
            queryItems: [
                URLQueryItem(name: "expectedWorkspaceId", value: operationScope.workspaceID),
                URLQueryItem(name: "expectedRevision", value: String(task.revision)),
            ],
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
        let linkedIDs = Set(task.conversations)
        let responseIDs = response.items.map(\.id)
        guard responseIDs.count == Set(responseIDs).count,
              responseIDs.allSatisfy(linkedIDs.contains) else {
            throw TodoLinkedConversationResponseError.invalidOwnerResponse
        }
        return response.items
    }

    private func sourceRequest(task: TodoTask, index: Int) throws -> (path: [String], query: [URLQueryItem]) {
        guard task.sources.indices.contains(index) else { throw TodoSourceError.invalidReference }
        let expected = task.sources[index]
        var query = [
            URLQueryItem(name: "revision", value: String(task.revision)),
            URLQueryItem(name: "type", value: expected.type),
            URLQueryItem(name: "id", value: expected.id),
        ]
        if let parentId = expected.parentId { query.append(URLQueryItem(name: "parentId", value: parentId)) }
        return (["api", "mobile", "v1", "todo", "tasks", task.id, "sources", String(index)], query)
    }

    func setViewPreference(_ view: TodoViewPreference) async throws -> TodoPreferences {
        try await api.patch(
            path: "/api/mobile/v1/todo/preferences",
            body: TodoPreferenceChange(view: view),
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func update(task: TodoTask, fields: TodoEditableFields) async throws -> TodoTask {
        try reserveTask(task.id)
        defer { modifyingTasks.remove(task.id) }
        try await requireNoPendingTaskChange(task.id)
        let scope = taskScope(task.id)
        let requestID = UUID()
        let payload = try canonicalJSON(TodoUpdateRequest(expectedRevision: task.revision, fields: fields))
        try await operationJournal.begin(
            scope: scope,
            requestID: requestID,
            payload: payload,
            baseRevision: String(task.revision),
            retryDeadline: now().addingTimeInterval(28 * 24 * 60 * 60)
        )
        return try await transmitUpdate(taskID: task.id, requestID: requestID, payload: payload)
    }

    func pendingUpdate(taskID: String) async throws -> PendingTodoUpdate? {
        guard let operation = try await operationJournal.pending(scope: taskScope(taskID)).first else { return nil }
        let body = try JSONDecoder().decode(TodoUpdateRequest.self, from: operation.payload)
        return PendingTodoUpdate(
            requestID: operation.requestID,
            taskID: taskID,
            fields: body.fields,
            retryable: operation.retryDeadline > now()
        )
    }

    func retryUpdate(_ pending: PendingTodoUpdate) async throws -> TodoTask {
        try reserveTask(pending.taskID)
        defer { modifyingTasks.remove(pending.taskID) }
        let scope = taskScope(pending.taskID)
        guard
            let operation = try await operationJournal.pending(scope: scope)
                .first(where: { $0.requestID == pending.requestID }),
            operation.retryDeadline > now(),
            case .retryExact = try await operationJournal.decision(
                requestID: operation.requestID,
                scope: scope,
                payload: operation.payload
            )
        else { throw TodoMutationError.retryWindowExpired }
        return try await transmitUpdate(
            taskID: pending.taskID,
            requestID: operation.requestID,
            payload: operation.payload
        )
    }

    func discardPendingUpdate(_ pending: PendingTodoUpdate) async throws {
        try reserveTask(pending.taskID)
        defer { modifyingTasks.remove(pending.taskID) }
        let operations = try await operationJournal.pending(scope: taskScope(pending.taskID))
        guard operations.contains(where: { $0.requestID == pending.requestID }) else { return }
        try await operationJournal.settle(requestID: pending.requestID)
    }

    private func transmitCreate(
        requestID: UUID,
        payload: Data,
        expectedSource: TodoSource?
    ) async throws -> TodoTask {
        let create = try JSONDecoder().decode(TodoCreateRequest.self, from: payload)
        let isMessageCapture = create.sources?.count == 1 && create.sources?.first?.type == "message"
        let path = isMessageCapture
            ? "/api/mobile/v1/todo/tasks/from-message"
            : "/api/mobile/v1/todo/tasks"
        do {
            let response: TodoTaskResponse = try await api.sendJSON(
                path: path,
                queryItems: [URLQueryItem(
                    name: "expectedWorkspaceId",
                    value: operationScope.workspaceID
                )],
                method: .post,
                jsonBody: payload,
                authentication: .bearer(tokens
                    .validAccessToken()),
                organisationId: organisationId,
                idempotencyKey: requestID.uuidString.lowercased()
            )
            if let expectedSource, !response.task.sources.contains(expectedSource) {
                throw APIClientError.invalidResponseBody
            }
            try await operationJournal.settle(requestID: requestID)
            return response.task
        } catch {
            if isMessageCapture, terminalCaptureFailure(error) {
                try await operationJournal.settle(requestID: requestID)
                throw error
            }
            if !isMessageCapture, definitive(error) {
                try await operationJournal.settle(requestID: requestID)
                throw error
            }
            throw TodoMutationError.uncertain
        }
    }

    private func transmitUpdate(taskID: String, requestID: UUID, payload: Data) async throws -> TodoTask {
        do {
            let response: TodoTaskResponse = try await api.sendJSON(
                path: "/api/mobile/v1/todo/tasks/\(taskID)",
                method: .patch,
                jsonBody: payload,
                authentication: .bearer(tokens.validAccessToken()),
                organisationId: organisationId,
                idempotencyKey: requestID.uuidString.lowercased()
            )
            try await operationJournal.settle(requestID: requestID)
            return response.task
        } catch {
            if definitive(error) { try await operationJournal.settle(requestID: requestID); throw error }
            throw TodoMutationError.uncertain
        }
    }

    private func taskScope(_ taskID: String) -> OperationScope {
        OperationScope(
            userID: operationScope.userID,
            organisationID: operationScope.organisationID,
            workspaceID: operationScope.workspaceID,
            owner: "todo",
            resourceID: taskID
        )
    }

    private func reserveCreate() throws {
        guard !creatingTask else { throw TodoMutationError.earlierCreateNeedsReview }
        creatingTask = true
    }

    private func canonicalJSON(_ value: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    private func definitive(_ error: Error) -> Bool {
        guard case let APIClientError.server(status, envelope) = error else { return false }
        return (400 ..< 500).contains(status) && status != 408 && status != 429
            && ![
                "organisation_changed", "workspace_changed", "request_conflict", "request_expired",
                "request_receipt_invalid",
            ]
            .contains(envelope.code)
    }

    private func terminalCaptureFailure(_ error: Error) -> Bool {
        guard case let APIClientError.server(status, envelope) = error else { return false }
        if status == 403 && envelope.code == "source_unavailable" { return true }
        return status == 409 && ["todo_full", "receipt_limit", "task_deleted"].contains(envelope.code)
    }
}

extension TodoRepository {
    func pendingCreate() async throws -> PendingTodoCreate? {
        guard let operation = try await operationJournal.pending(scope: operationScope).first else { return nil }
        let body = try JSONDecoder().decode(TodoCreateRequest.self, from: operation.payload)
        return PendingTodoCreate(
            requestID: operation.requestID,
            title: body.title,
            retryable: operation.retryDeadline > now()
        )
    }

    func create(title: String) async throws -> TodoTask {
        try await beginCreate(title: title, sources: nil)
    }

    func capture(title: String, source: TodoSource) async throws -> TodoTask {
        try await beginCreate(title: title, sources: [source])
    }

    private func beginCreate(title: String, sources: [TodoSource]?) async throws -> TodoTask {
        try reserveCreate()
        defer { creatingTask = false }
        if try await pendingCreate() != nil { throw TodoMutationError.earlierCreateNeedsReview }
        let requestID = UUID()
        let body = try canonicalJSON(TodoCreateRequest(title: title, sources: sources))
        try await operationJournal.begin(
            scope: operationScope,
            requestID: requestID,
            payload: body,
            baseRevision: nil,
            retryDeadline: now().addingTimeInterval(28 * 24 * 60 * 60)
        )
        return try await transmitCreate(
            requestID: requestID,
            payload: body,
            expectedSource: sources?.first
        )
    }

    func retryCreate(_ pending: PendingTodoCreate) async throws -> TodoTask {
        try reserveCreate()
        defer { creatingTask = false }
        let operations = try await operationJournal.pending(scope: operationScope)
        guard let operation = operations.first(where: { $0.requestID == pending.requestID }) else {
            throw TodoMutationError.earlierCreateNeedsReview
        }
        guard operation.retryDeadline > now() else { throw TodoMutationError.retryWindowExpired }
        guard
            case .retryExact = try await operationJournal.decision(
                requestID: operation.requestID,
                scope: operationScope,
                payload: operation.payload
            )
        else { throw TodoMutationError.retryWindowExpired }
        return try await transmitCreate(
            requestID: operation.requestID,
            payload: operation.payload,
            expectedSource: nil
        )
    }

    func discardPendingCreate(_ pending: PendingTodoCreate) async throws {
        try reserveCreate()
        defer { creatingTask = false }
        try await operationJournal.settle(requestID: pending.requestID)
    }
}

extension TodoRepository {
    func pendingBoardChanges() async throws -> [PendingTodoBoardChange] {
        let operations = try await operationJournal.pending(
            userID: operationScope.userID,
            organisationID: operationScope.organisationID,
            workspaceID: operationScope.workspaceID,
            owner: "todo-lifecycle"
        )
        return try operations.map { operation in
            let change = try JSONDecoder().decode(TodoBoardChangePayload.self, from: operation.payload)
            return PendingTodoBoardChange(
                requestID: operation.requestID,
                taskID: operation.scope.resourceID,
                title: change.title,
                action: change.action,
                retryable: operation.retryDeadline > now()
            )
        }
    }

    func changeLifecycle(task: TodoTask, action: TodoBoardAction) async throws {
        guard action != .move, task.archived == (action != .archive) else {
            throw TodoMutationError.invalidLifecycleAction
        }
        let body = try canonicalJSON(TodoLifecycleRequest(
            expectedRevision: task.revision,
            archived: action == .delete ? nil : action == .archive
        ))
        try await submitBoardChange(task: task, action: action, body: body)
    }

    func move(task: TodoTask, request: TodoMoveRequest) async throws {
        guard !task.archived, request.expectedRevision == task.revision, request.expectedBoardRevision >= 0,
              request.beforeId != task.id else { throw TodoMutationError.invalidMove }
        try await submitBoardChange(task: task, action: .move, body: canonicalJSON(request))
    }

    private func submitBoardChange(task: TodoTask, action: TodoBoardAction, body: Data) async throws {
        try reserveTask(task.id)
        defer { modifyingTasks.remove(task.id) }
        try await requireNoPendingTaskChange(task.id)
        let change = TodoBoardChangePayload(action: action, title: task.title, body: body)
        let operation = try await operationJournal.begin(
            scope: boardChangeScope(task.id),
            requestID: UUID(),
            payload: canonicalJSON(change),
            baseRevision: String(task.revision),
            retryDeadline: now().addingTimeInterval(28 * 24 * 60 * 60)
        )
        try await transmitBoardChange(operation, change: change)
    }

    func retryBoardChange(_ pending: PendingTodoBoardChange) async throws {
        try reserveTask(pending.taskID)
        defer { modifyingTasks.remove(pending.taskID) }
        let scope = boardChangeScope(pending.taskID)
        guard let operation = try await operationJournal.pending(scope: scope)
            .first(where: { $0.requestID == pending.requestID }),
            case .retryExact = try await operationJournal.decision(
                requestID: operation.requestID,
                scope: scope,
                payload: operation.payload
            ) else { throw TodoMutationError.retryWindowExpired }
        let change = try JSONDecoder().decode(TodoBoardChangePayload.self, from: operation.payload)
        try await transmitBoardChange(operation, change: change)
    }

    func discardPendingBoardChange(_ pending: PendingTodoBoardChange) async throws {
        try reserveTask(pending.taskID)
        defer { modifyingTasks.remove(pending.taskID) }
        let operations = try await operationJournal.pending(scope: boardChangeScope(pending.taskID))
        guard operations.contains(where: { $0.requestID == pending.requestID }) else { return }
        try await operationJournal.settle(requestID: pending.requestID)
    }

    private func transmitBoardChange(_ operation: PendingOperation, change: TodoBoardChangePayload) async throws {
        let id = operation.scope.resourceID
        let taskPath = ["api", "mobile", "v1", "todo", "tasks", id]
        let method: JSONMutationMethod = switch change.action {
        case .move: .post
        case .delete: .delete
        case .archive, .restore: .patch
        }
        do {
            let response: TodoBoardChangeResponse = try await api.sendJSON(
                pathSegments: change.action == .move ? taskPath + ["move"] : taskPath,
                method: method,
                jsonBody: change.body,
                authentication: .bearer(tokens.validAccessToken()),
                organisationId: organisationId,
                idempotencyKey: operation.requestID.uuidString.lowercased()
            )
            guard response.boardRevision > 0,
                  change.action == .delete ? response.task == nil : response.task?.id == id else {
                throw APIClientError.invalidResponseBody
            }
            try await operationJournal.settle(requestID: operation.requestID)
        } catch {
            if definitive(error) {
                try await operationJournal.settle(requestID: operation.requestID)
                throw error
            }
            throw TodoMutationError.uncertain
        }
    }

    private func reserveTask(_ taskID: String) throws {
        guard modifyingTasks.insert(taskID).inserted else { throw TodoMutationError.earlierUpdateNeedsReview }
    }

    private func requireNoPendingTaskChange(_ taskID: String) async throws {
        guard try await operationJournal.pending(scope: taskScope(taskID)).isEmpty,
              try await operationJournal.pending(scope: boardChangeScope(taskID)).isEmpty else {
            throw TodoMutationError.earlierUpdateNeedsReview
        }
    }

    private func boardChangeScope(_ taskID: String) -> OperationScope {
        OperationScope(
            userID: operationScope.userID,
            organisationID: operationScope.organisationID,
            workspaceID: operationScope.workspaceID,
            owner: "todo-lifecycle",
            resourceID: taskID
        )
    }
}

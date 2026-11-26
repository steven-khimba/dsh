import Foundation

protocol TodoAssistantChangesServing: Sendable {
    func assistantChanges(cursor: String?) async throws -> TodoAssistantChangesPage
    func assistantChangeConversation(_ change: TodoAssistantChange) async throws -> ConversationSummary
    func pendingAssistantUndos() async throws -> [PendingTodoAssistantUndo]
    func undoAssistantChange(_ change: TodoAssistantChange) async throws -> TodoAssistantUndoReceipt
    func retryAssistantUndo(_ pending: PendingTodoAssistantUndo) async throws -> TodoAssistantUndoReceipt
    func discardPendingAssistantUndo(_ pending: PendingTodoAssistantUndo) async throws
}

struct TodoAssistantChange: Decodable, Hashable, Identifiable, Sendable {
    let receiptId: String
    let taskId: String
    let title: String
    let createdAt: String
    let undoable: Bool
    let afterRevision: Int

    var id: String { "\(receiptId):\(taskId):\(afterRevision)" }
}

struct TodoAssistantChangesPage: Decodable, Equatable, Sendable {
    let changes: [TodoAssistantChange]
    let nextCursor: String?
}

struct TodoAssistantUndoReceipt: Decodable, Equatable, Sendable {
    let undone: Bool
    let receiptId: String
    let taskId: String
    let afterRevision: Int
}

struct PendingTodoAssistantUndo: Equatable, Identifiable, Sendable {
    let requestID: UUID
    let receiptID: String
    let taskID: String
    let title: String
    let afterRevision: Int
    let retryable: Bool

    var id: UUID { requestID }
}

enum TodoAssistantChangesError: Error, Equatable, Sendable {
    case earlierUndoNeedsReview
    case invalidOwnerResponse
    case notUndoable
    case retryWindowExpired
    case uncertain
}

actor TodoAssistantChangesRepository: TodoAssistantChangesServing {
    private static let receiptRetention: TimeInterval = 7 * 24 * 60 * 60
    private static let journalOwner = "todo-assistant-undo"

    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let userID: String
    private let organisationID: String
    private let workspaceID: String
    private let operationJournal: OperationJournal
    private let now: @Sendable () -> Date
    private var activeReceipts: Set<String> = []

    init(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userID: String,
        organisationID: String,
        workspaceID: String,
        operationJournal: OperationJournal,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.api = api
        self.tokens = tokens
        self.userID = userID
        self.organisationID = organisationID
        self.workspaceID = workspaceID
        self.operationJournal = operationJournal
        self.now = now
    }

    func assistantChanges(cursor: String?) async throws -> TodoAssistantChangesPage {
        var query = [URLQueryItem(name: "expectedWorkspaceId", value: workspaceID)]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        let page: TodoAssistantChangesPage = try await api.get(
            path: "/api/mobile/v1/todo/assistant-changes",
            queryItems: query,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationID
        )
        guard page.changes.allSatisfy({ UUID(uuidString: $0.receiptId) != nil }) else {
            throw TodoAssistantChangesError.invalidOwnerResponse
        }
        return page
    }

    func assistantChangeConversation(_ change: TodoAssistantChange) async throws -> ConversationSummary {
        guard UUID(uuidString: change.receiptId) != nil else {
            throw TodoAssistantChangesError.invalidOwnerResponse
        }
        return try await api.get(
            pathSegments: [
                "api", "mobile", "v1", "todo", "assistant-changes", change.receiptId, "conversation",
            ],
            queryItems: query(for: change.taskId, afterRevision: change.afterRevision),
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationID
        )
    }

    func pendingAssistantUndos() async throws -> [PendingTodoAssistantUndo] {
        try await operations().map { operation in
            let body = try decode(operation)
            return PendingTodoAssistantUndo(
                requestID: operation.requestID,
                receiptID: body.receiptId,
                taskID: body.taskId,
                title: body.title,
                afterRevision: body.afterRevision,
                retryable: operation.retryDeadline > now()
            )
        }
    }

    func undoAssistantChange(_ change: TodoAssistantChange) async throws -> TodoAssistantUndoReceipt {
        guard change.undoable else { throw TodoAssistantChangesError.notUndoable }
        guard UUID(uuidString: change.receiptId) != nil else {
            throw TodoAssistantChangesError.invalidOwnerResponse
        }
        try reserve(change.receiptId)
        defer { activeReceipts.remove(change.receiptId) }
        let scope = scope(receiptID: change.receiptId)
        guard try await operationJournal.pending(scope: scope).isEmpty else {
            throw TodoAssistantChangesError.earlierUndoNeedsReview
        }
        let deadline = try retryDeadline(createdAt: change.createdAt)
        let requestID = UUID()
        let payload = try canonicalJSON(UndoOperation(
            receiptId: change.receiptId,
            taskId: change.taskId,
            title: change.title,
            afterRevision: change.afterRevision,
            createdAt: change.createdAt
        ))
        try await operationJournal.begin(
            scope: scope,
            requestID: requestID,
            payload: payload,
            baseRevision: nil,
            retryDeadline: deadline
        )
        return try await transmit(requestID: requestID, scope: scope, payload: payload)
    }

    func retryAssistantUndo(_ pending: PendingTodoAssistantUndo) async throws -> TodoAssistantUndoReceipt {
        try reserve(pending.receiptID)
        defer { activeReceipts.remove(pending.receiptID) }
        let scope = scope(receiptID: pending.receiptID)
        guard let operation = try await operationJournal.pending(scope: scope)
            .first(where: { $0.requestID == pending.requestID }),
            operation.retryDeadline > now(),
            case .retryExact = try await operationJournal.decision(
                requestID: operation.requestID,
                scope: scope,
                payload: operation.payload
            )
        else { throw TodoAssistantChangesError.retryWindowExpired }
        return try await transmit(requestID: operation.requestID, scope: scope, payload: operation.payload)
    }

    func discardPendingAssistantUndo(_ pending: PendingTodoAssistantUndo) async throws {
        try reserve(pending.receiptID)
        defer { activeReceipts.remove(pending.receiptID) }
        let scope = scope(receiptID: pending.receiptID)
        let operation = try await operationJournal.pending(scope: scope)
            .first(where: { $0.requestID == pending.requestID })
        guard operation != nil else { return }
        try await operationJournal.settle(requestID: pending.requestID)
    }

    private func transmit(
        requestID: UUID,
        scope: OperationScope,
        payload: Data
    ) async throws -> TodoAssistantUndoReceipt {
        let body = try decode(payload: payload, scope: scope)
        do {
            let receipt: TodoAssistantUndoReceipt = try await api.sendJSON(
                path: "/api/mobile/v1/todo/assistant-changes/\(body.receiptId)/undo",
                queryItems: query(for: body.taskId, afterRevision: body.afterRevision),
                method: .post,
                jsonBody: Data("{}".utf8),
                authentication: .bearer(tokens.validAccessToken()),
                organisationId: organisationID,
                idempotencyKey: requestID.uuidString.lowercased()
            )
            guard receipt.undone, receipt.receiptId == body.receiptId,
                  receipt.taskId == body.taskId, receipt.afterRevision == body.afterRevision,
                  UUID(uuidString: receipt.receiptId) != nil else {
                throw TodoAssistantChangesError.invalidOwnerResponse
            }
            try await operationJournal.settle(requestID: requestID)
            return receipt
        } catch {
            if terminalOwnerFailure(error) {
                try await operationJournal.settle(requestID: requestID)
                throw error
            }
            throw TodoAssistantChangesError.uncertain
        }
    }

    private func operations() async throws -> [PendingOperation] {
        try await operationJournal.pending(
            userID: userID,
            organisationID: organisationID,
            workspaceID: workspaceID,
            owner: Self.journalOwner
        )
    }

    private func scope(receiptID: String) -> OperationScope {
        OperationScope(
            userID: userID,
            organisationID: organisationID,
            workspaceID: workspaceID,
            owner: Self.journalOwner,
            resourceID: receiptID
        )
    }

    private func query(for taskID: String, afterRevision: Int) -> [URLQueryItem] {
        [
            URLQueryItem(name: "expectedWorkspaceId", value: workspaceID),
            URLQueryItem(name: "expectedTaskId", value: taskID),
            URLQueryItem(name: "expectedAfterRevision", value: String(afterRevision)),
        ]
    }

    private func decode(_ operation: PendingOperation) throws -> UndoOperation {
        try decode(payload: operation.payload, scope: operation.scope)
    }

    private func decode(payload: Data, scope: OperationScope) throws -> UndoOperation {
        let body = try JSONDecoder().decode(UndoOperation.self, from: payload)
        guard UUID(uuidString: body.receiptId) != nil,
              scope == self.scope(receiptID: body.receiptId) else {
            throw OperationJournalError.corruptRecord
        }
        return body
    }

    private func reserve(_ receiptID: String) throws {
        guard activeReceipts.insert(receiptID).inserted else {
            throw TodoAssistantChangesError.earlierUndoNeedsReview
        }
    }

    private func retryDeadline(createdAt: String) throws -> Date {
        guard let receiptDate = Self.parseDate(createdAt) else {
            throw TodoAssistantChangesError.invalidOwnerResponse
        }
        let current = now()
        let deadline = receiptDate.addingTimeInterval(Self.receiptRetention)
        guard deadline > current else { throw TodoAssistantChangesError.retryWindowExpired }
        return deadline
    }

    private func canonicalJSON(_ value: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    private func terminalOwnerFailure(_ error: Error) -> Bool {
        guard case let APIClientError.server(status, envelope) = error else { return false }
        return (status == 404 && envelope.code == "undo_expired")
            || (status == 409 && envelope.code == "undo_conflict")
    }

    private static func parseDate(_ value: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: value) { return date }
        return ISO8601DateFormatter().date(from: value)
    }
}

private struct UndoOperation: Codable {
    let receiptId: String
    let taskId: String
    let title: String
    let afterRevision: Int
    let createdAt: String
}

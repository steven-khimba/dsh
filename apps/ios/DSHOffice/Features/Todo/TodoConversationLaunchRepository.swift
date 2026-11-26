import CryptoKit
import Foundation

protocol TodoConversationLaunching: Sendable {
    func conversationContext(for task: TodoTask) async throws -> TodoConversationContext
    func pendingConversationLaunches() async throws -> [PendingTodoConversationLaunch]
    func launchConversation(
        for task: TodoTask,
        propertyID: String?
    ) async throws -> TodoConversationLaunchResult
    func retryConversationLaunch(
        _ pending: PendingTodoConversationLaunch
    ) async throws -> TodoConversationLaunchResult
    func discardPendingConversationLaunch(_ pending: PendingTodoConversationLaunch) async throws
}

protocol TodoConversationLaunchDraftStoring: Sendable {
    func installLaunchDraftIfAbsent(
        conversationID: String,
        baseRevision: String,
        text: String
    ) async throws -> TodoConversationLaunchDraftDisposition
}

enum TodoConversationLaunchDraftDisposition: Equatable, Sendable {
    case installed
    case preservedExisting
}

struct TodoConversationProperty: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let title: String
}

struct TodoConversationContext: Decodable, Equatable, Sendable {
    let properties: [TodoConversationProperty]
    let revision: Int
}

struct TodoConversationLaunchResult: Equatable, Sendable {
    let conversation: ConversationSummary
    let taskRevision: Int
    let draftPrepared: Bool
}

struct PendingTodoConversationLaunch: Equatable, Identifiable, Sendable {
    let requestID: UUID
    let taskID: String
    let title: String
    let expectedRevision: Int
    let propertyID: String?
    let retryable: Bool

    var id: UUID { requestID }
}

enum TodoConversationLaunchError: Error, Equatable, Sendable {
    case earlierLaunchNeedsReview
    case invalidContext
    case invalidOwnerResponse
    case retryWindowExpired
    case uncertain
}

actor TodoConversationLaunchRepository: TodoConversationLaunching {
    private static let journalOwner = "todo-conversation-launch"
    private static let retryWindow: TimeInterval = 28 * 24 * 60 * 60

    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let userID: String
    private let organisationID: String
    private let workspaceID: String
    private let operationJournal: OperationJournal
    private let draftStore: any TodoConversationLaunchDraftStoring
    private let now: @Sendable () -> Date
    private let makeRequestID: @Sendable () -> UUID
    private var activeTasks: Set<String> = []

    init(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userID: String,
        organisationID: String,
        workspaceID: String,
        operationJournal: OperationJournal,
        draftStore: any TodoConversationLaunchDraftStoring,
        now: @escaping @Sendable () -> Date = Date.init,
        makeRequestID: @escaping @Sendable () -> UUID = UUID.init
    ) {
        self.api = api
        self.tokens = tokens
        self.userID = userID
        self.organisationID = organisationID
        self.workspaceID = workspaceID
        self.operationJournal = operationJournal
        self.draftStore = draftStore
        self.now = now
        self.makeRequestID = makeRequestID
    }

    func conversationContext(for task: TodoTask) async throws -> TodoConversationContext {
        let context: TodoConversationContext = try await api.get(
            pathSegments: [
                "api", "mobile", "v1", "todo", "tasks", task.id, "conversation-context",
            ],
            queryItems: [
                URLQueryItem(name: "expectedWorkspaceId", value: workspaceID),
                URLQueryItem(name: "expectedRevision", value: String(task.revision)),
            ],
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationID
        )
        let propertyIDs = context.properties.map(\.id)
        guard canonicalTaskID(task.id) != nil,
              task.revision >= 0, task.revision < Int.max, context.revision == task.revision,
              propertyIDs.count == Set(propertyIDs).count,
              context.properties.allSatisfy({ !$0.id.isEmpty && !$0.title.isEmpty }) else {
            throw TodoConversationLaunchError.invalidContext
        }
        return context
    }

    func pendingConversationLaunches() async throws -> [PendingTodoConversationLaunch] {
        try await operations().map { operation in
            let stored = try decode(operation)
            return PendingTodoConversationLaunch(
                requestID: operation.requestID,
                taskID: stored.request.taskId,
                title: stored.title,
                expectedRevision: stored.request.expectedRevision,
                propertyID: stored.request.propertyId,
                retryable: operation.retryDeadline > now()
            )
        }
    }

    func launchConversation(
        for task: TodoTask,
        propertyID: String?
    ) async throws -> TodoConversationLaunchResult {
        guard canonicalTaskID(task.id) != nil,
              task.revision >= 0, task.revision < Int.max,
              propertyID.map({ !$0.isEmpty }) ?? true else {
            throw TodoConversationLaunchError.invalidContext
        }
        try reserve(task.id)
        defer { activeTasks.remove(task.id) }
        let operationScope = scope(taskID: task.id)
        guard try await operationJournal.pending(scope: operationScope).isEmpty else {
            throw TodoConversationLaunchError.earlierLaunchNeedsReview
        }
        let requestID = makeRequestID()
        let stored = StoredConversationLaunch(
            title: task.title,
            request: TodoConversationLaunchRequest(
                requestId: requestID.uuidString.lowercased(),
                taskId: task.id,
                expectedWorkspaceId: workspaceID,
                expectedRevision: task.revision,
                propertyId: propertyID
            )
        )
        let payload = try canonicalJSON(stored)
        try await operationJournal.begin(
            scope: operationScope,
            requestID: requestID,
            payload: payload,
            baseRevision: String(task.revision),
            retryDeadline: now().addingTimeInterval(Self.retryWindow)
        )
        return try await transmit(operationScope, requestID: requestID, payload: payload)
    }

    func retryConversationLaunch(
        _ pending: PendingTodoConversationLaunch
    ) async throws -> TodoConversationLaunchResult {
        try reserve(pending.taskID)
        defer { activeTasks.remove(pending.taskID) }
        let operationScope = scope(taskID: pending.taskID)
        guard let operation = try await operationJournal.pending(scope: operationScope)
            .first(where: { $0.requestID == pending.requestID }),
            operation.retryDeadline > now(),
            case .retryExact = try await operationJournal.decision(
                requestID: operation.requestID,
                scope: operationScope,
                payload: operation.payload
            )
        else { throw TodoConversationLaunchError.retryWindowExpired }
        let stored = try decode(operation)
        guard stored.title == pending.title,
              stored.request.expectedRevision == pending.expectedRevision,
              stored.request.propertyId == pending.propertyID else {
            throw OperationJournalError.requestIdentityConflict
        }
        return try await transmit(
            operationScope,
            requestID: operation.requestID,
            payload: operation.payload
        )
    }

    func discardPendingConversationLaunch(_ pending: PendingTodoConversationLaunch) async throws {
        try reserve(pending.taskID)
        defer { activeTasks.remove(pending.taskID) }
        let operations = try await operationJournal.pending(scope: scope(taskID: pending.taskID))
        guard let operation = operations.first(where: { $0.requestID == pending.requestID }) else { return }
        let stored = try decode(operation)
        guard stored.title == pending.title,
              stored.request.expectedRevision == pending.expectedRevision,
              stored.request.propertyId == pending.propertyID else {
            throw OperationJournalError.requestIdentityConflict
        }
        try await operationJournal.settle(requestID: pending.requestID)
    }

    private func transmit(
        _ operationScope: OperationScope,
        requestID: UUID,
        payload: Data
    ) async throws -> TodoConversationLaunchResult {
        let stored = try decode(payload: payload, operationScope: operationScope, requestID: requestID)
        let requestPayload = try canonicalJSON(stored.request.wireRequest)
        do {
            let response: TodoConversationLaunchResponse = try await api.sendJSON(
                pathSegments: [
                    "api", "mobile", "v1", "todo", "tasks", stored.request.taskId,
                    "conversation-launches",
                ],
                method: .post,
                jsonBody: requestPayload,
                authentication: .bearer(tokens.validAccessToken()),
                organisationId: organisationID,
                idempotencyKey: requestID.uuidString.lowercased()
            )
            return try await accept(response, requestID: requestID, stored: stored)
        } catch {
            if error is TodoConversationLaunchError { throw error }
            throw TodoConversationLaunchError.uncertain
        }
    }

    private func accept(
        _ response: TodoConversationLaunchResponse,
        requestID: UUID,
        stored: StoredConversationLaunch
    ) async throws -> TodoConversationLaunchResult {
        guard response.taskRevision >= stored.request.expectedRevision + 1,
              response.conversation.id == conversationID(for: stored.request),
              valid(response.conversation) else {
            throw TodoConversationLaunchError.invalidOwnerResponse
        }
        if let draft = response.draft {
            guard response.taskRevision == stored.request.expectedRevision + 1,
                  !draft.text.isEmpty,
                  draft.text.utf16.count <= 32_000,
                  draft.baseRevision == response.conversation.revision else {
                throw TodoConversationLaunchError.invalidOwnerResponse
            }
            _ = try await draftStore.installLaunchDraftIfAbsent(
                conversationID: response.conversation.id,
                baseRevision: draft.baseRevision,
                text: draft.text
            )
            try await operationJournal.settle(requestID: requestID)
            return TodoConversationLaunchResult(
                conversation: response.conversation,
                taskRevision: response.taskRevision,
                draftPrepared: true
            )
        }
        try await operationJournal.settle(requestID: requestID)
        return TodoConversationLaunchResult(
            conversation: response.conversation,
            taskRevision: response.taskRevision,
            draftPrepared: false
        )
    }

    private func operations() async throws -> [PendingOperation] {
        try await operationJournal.pending(
            userID: userID,
            organisationID: organisationID,
            workspaceID: workspaceID,
            owner: Self.journalOwner
        )
    }

    private func scope(taskID: String) -> OperationScope {
        OperationScope(
            userID: userID,
            organisationID: organisationID,
            workspaceID: workspaceID,
            owner: Self.journalOwner,
            resourceID: taskID
        )
    }

    private func decode(_ operation: PendingOperation) throws -> StoredConversationLaunch {
        let stored = try decode(
            payload: operation.payload,
            operationScope: operation.scope,
            requestID: operation.requestID
        )
        guard operation.baseRevision == String(stored.request.expectedRevision) else {
            throw OperationJournalError.corruptRecord
        }
        return stored
    }

    private func decode(
        payload: Data,
        operationScope: OperationScope,
        requestID: UUID
    ) throws -> StoredConversationLaunch {
        let stored = try JSONDecoder().decode(StoredConversationLaunch.self, from: payload)
        guard operationScope == scope(taskID: stored.request.taskId),
              stored.request.requestId == requestID.uuidString.lowercased(),
              stored.request.expectedWorkspaceId == workspaceID,
              canonicalTaskID(stored.request.taskId) != nil,
              stored.request.expectedRevision >= 0, stored.request.expectedRevision < Int.max,
              operationScope.resourceID == stored.request.taskId else {
            throw OperationJournalError.corruptRecord
        }
        return stored
    }

    private func reserve(_ taskID: String) throws {
        guard activeTasks.insert(taskID).inserted else {
            throw TodoConversationLaunchError.earlierLaunchNeedsReview
        }
    }

    private func canonicalJSON(_ value: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }

    private func valid(_ conversation: ConversationSummary) -> Bool {
        !conversation.id.isEmpty && !conversation.title.isEmpty
            && conversation.createdAt.isFinite && conversation.createdAt >= 0
            && (0 ... 50_000).contains(conversation.eventCount)
            && conversation.revision == String(conversation.eventCount)
    }

    private func canonicalTaskID(_ taskID: String) -> String? {
        guard let value = UUID(uuidString: taskID) else { return nil }
        let canonical = value.uuidString.lowercased()
        return taskID == canonical ? canonical : nil
    }

    private func conversationID(for request: TodoConversationLaunchRequest) -> String {
        let taskID = canonicalTaskID(request.taskId) ?? ""
        let identity = [
            "native-todo-launch",
            workspaceID,
            request.requestId,
            taskID,
            String(request.expectedRevision),
            request.propertyId ?? "",
        ].joined(separator: "\0")
        let digest = Data(SHA256.hash(data: Data(identity.utf8))).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "ios-\(digest)"
    }
}

private struct StoredConversationLaunch: Codable {
    let title: String
    let request: TodoConversationLaunchRequest
}

private struct TodoConversationLaunchRequest: Codable {
    let requestId: String
    let taskId: String
    let expectedWorkspaceId: String
    let expectedRevision: Int
    let propertyId: String?

    var wireRequest: TodoConversationLaunchWireRequest {
        TodoConversationLaunchWireRequest(
            requestId: requestId,
            expectedWorkspaceId: expectedWorkspaceId,
            expectedRevision: expectedRevision,
            propertyId: propertyId
        )
    }
}

private struct TodoConversationLaunchWireRequest: Encodable {
    let requestId: String
    let expectedWorkspaceId: String
    let expectedRevision: Int
    let propertyId: String?
}

private struct TodoConversationLaunchResponse: Decodable {
    let conversation: ConversationSummary
    let taskRevision: Int
    let draft: TodoConversationLaunchDraft?
}

private struct TodoConversationLaunchDraft: Decodable {
    let text: String
    let baseRevision: String
}

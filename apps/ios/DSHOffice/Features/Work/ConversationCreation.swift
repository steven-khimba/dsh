import Foundation

protocol ConversationCreating: Sendable {
    func createConversation(requestBody: Data) async throws -> ConversationSummary
}

protocol PropertyConversationCreating: Sendable {
    func createPropertyConversation(requestBody: Data) async throws -> ConversationSummary
    func verifyPropertyContext(propertyId: String, revision: Int) async throws
}

protocol ConversationForking: Sendable {
    func forkConversation(sourceID: String, requestBody: Data) async throws -> ConversationSummary
}

struct ConversationForkSource: Equatable {
    let id: String
    let title: String
    let revision: String
}

struct ConversationPropertyContext: Codable, Equatable, Sendable {
    let propertyId: String
    let propertyRevision: Int
}

struct PendingConversationCreation: Equatable, Identifiable {
    let id: UUID
    let requestBody: Data
    let source: ConversationForkSource?
    let property: ConversationPropertyContext?

    init(
        id: UUID, requestBody: Data, source: ConversationForkSource?,
        property: ConversationPropertyContext? = nil
    ) {
        self.id = id
        self.requestBody = requestBody
        self.source = source
        self.property = property
    }

    func accepts(_ receipt: ConversationSummary) -> Bool {
        let suffix = receipt.id.dropFirst(4).utf8
        return receipt.id.hasPrefix("ios-") && suffix.count == 43 && receipt.id != source?.id
            && suffix.allSatisfy(Self.isBase64URLByte) && receipt.createdAt.isFinite && receipt.createdAt >= 0
            && (0...50_000).contains(receipt.eventCount) && receipt.revision == String(receipt.eventCount)
            && !receipt.title.isEmpty && receipt.title.utf16.count <= 200
    }

    private static func isBase64URLByte(_ byte: UInt8) -> Bool {
        (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) || byte == 45 || byte == 95
    }
}

enum ConversationCreationIssue {
    case retry(PendingConversationCreation, String)
    case refreshFork(ConversationForkSource, String)
    case notice(String)

    var message: String {
        switch self {
        case let .retry(_, message), let .refreshFork(_, message), let .notice(message): message
        }
    }
}

struct ConversationCreationJournal: Sendable {
    let journal: OperationJournal
    let userID: String
    let organisationID: String
    let workspaceID: String
    private static let forkOwner = "conversation-fork"
    private static let propertyOwner = "property-conversation-creation"

    func pending() async throws -> PendingConversationCreation? {
        try await pendingOperation(sourceID: nil).map(decode)
    }

    func pendingForks() async throws -> [PendingConversationCreation] {
        try await journal.pending(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID, owner: Self.forkOwner
        ).map(decode)
    }

    func pendingProperties() async throws -> [PendingConversationCreation] {
        try await journal.pending(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID,
            owner: Self.propertyOwner
        ).map(decode)
    }

    func begin() async throws -> PendingConversationCreation {
        guard try await pending() == nil else { throw OperationJournalError.requestIdentityConflict }
        let id = UUID()
        let payload = try JSONEncoder().encode(ConversationCreationRequest(
            requestId: id.uuidString.lowercased(), expectedWorkspaceId: workspaceID
        ))
        return try await persist(id: id, payload: payload, source: nil)
    }

    func beginFork(_ conversation: ConversationSummary) async throws -> PendingConversationCreation {
        let source = ConversationForkSource(
            id: conversation.id, title: conversation.title, revision: conversation.revision)
        guard try await pendingOperation(sourceID: source.id) == nil else {
            throw OperationJournalError.requestIdentityConflict
        }
        let id = UUID()
        let body = try JSONEncoder().encode(ConversationForkRequest(
            requestId: id.uuidString.lowercased(), expectedWorkspaceId: workspaceID, expectedRevision: source.revision
        ))
        let payload = try JSONEncoder().encode(StoredConversationFork(title: source.title, requestBody: body))
        return try await persist(id: id, payload: payload, source: source)
    }

    func beginProperty(_ property: ConversationPropertyContext) async throws -> PendingConversationCreation {
        guard try await pendingOperation(property: property) == nil else {
            throw OperationJournalError.requestIdentityConflict
        }
        let id = UUID()
        let payload = try JSONEncoder().encode(PropertyConversationCreationRequest(
            requestId: id.uuidString.lowercased(), expectedWorkspaceId: workspaceID,
            propertyId: property.propertyId, expectedPropertyRevision: property.propertyRevision
        ))
        let operation = try await journal.begin(
            scope: scope(property: property), requestID: id, payload: payload,
            baseRevision: String(property.propertyRevision), retryDeadline: .distantFuture
        )
        return try decode(operation)
    }

    func verify(_ creation: PendingConversationCreation) async throws -> PendingConversationCreation {
        guard let operation = try await pendingOperation(for: creation),
              try decode(operation) == creation,
              case .retryExact = try await journal.decision(
                  requestID: creation.id, scope: operation.scope, payload: operation.payload
              ) else { throw OperationJournalError.requestIdentityConflict }
        return creation
    }

    func settle(_ creation: PendingConversationCreation) async throws {
        _ = try await verify(creation)
        try await journal.settle(requestID: creation.id)
    }

    private func persist(
        id: UUID, payload: Data, source: ConversationForkSource?
    ) async throws -> PendingConversationCreation {
        let operation = try await journal.begin(
            scope: scope(sourceID: source?.id), requestID: id, payload: payload, baseRevision: source?.revision,
            // The owner derives a stable conversation ID and retains its deletion tombstone.
            retryDeadline: .distantFuture
        )
        return try decode(operation)
    }

    private func pendingOperation(sourceID: String?) async throws -> PendingOperation? {
        let operations = try await journal.pending(scope: scope(sourceID: sourceID))
        guard operations.count <= 1 else { throw OperationJournalError.requestIdentityConflict }
        return operations.first
    }

    private func pendingOperation(property: ConversationPropertyContext) async throws -> PendingOperation? {
        let operations = try await journal.pending(scope: scope(property: property))
        guard operations.count <= 1 else { throw OperationJournalError.requestIdentityConflict }
        return operations.first
    }

    private func pendingOperation(for creation: PendingConversationCreation) async throws -> PendingOperation? {
        if let property = creation.property { return try await pendingOperation(property: property) }
        return try await pendingOperation(sourceID: creation.source?.id)
    }

    private func scope(sourceID: String?) -> OperationScope {
        OperationScope(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID,
            owner: sourceID == nil ? "conversation-creation" : Self.forkOwner, resourceID: sourceID ?? "new"
        )
    }

    private func scope(property: ConversationPropertyContext) -> OperationScope {
        OperationScope(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID,
            owner: Self.propertyOwner, resourceID: "\(property.propertyId):\(property.propertyRevision)"
        )
    }

    private func decode(_ operation: PendingOperation) throws -> PendingConversationCreation {
        if operation.scope.owner == Self.forkOwner { return try decodeFork(operation) }
        if operation.scope.owner == Self.propertyOwner { return try decodeProperty(operation) }
        let body = try JSONDecoder().decode(ConversationCreationRequest.self, from: operation.payload)
        guard operation.scope == scope(sourceID: nil), operation.baseRevision == nil,
              body.requestId == operation.requestID.uuidString.lowercased(),
              body.expectedWorkspaceId == workspaceID else { throw OperationJournalError.corruptRecord }
        return PendingConversationCreation(id: operation.requestID, requestBody: operation.payload, source: nil)
    }

    private func decodeFork(_ operation: PendingOperation) throws -> PendingConversationCreation {
        let decoder = JSONDecoder()
        let stored = try decoder.decode(StoredConversationFork.self, from: operation.payload)
        let body = try decoder.decode(ConversationForkRequest.self, from: stored.requestBody)
        let sourceID = operation.scope.resourceID
        guard operation.scope == scope(sourceID: sourceID), operation.baseRevision == body.expectedRevision,
              body.requestId == operation.requestID.uuidString.lowercased(),
              body.expectedWorkspaceId == workspaceID else { throw OperationJournalError.corruptRecord }
        let source = ConversationForkSource(id: sourceID, title: stored.title, revision: body.expectedRevision)
        return PendingConversationCreation(id: operation.requestID, requestBody: stored.requestBody, source: source)
    }

    private func decodeProperty(_ operation: PendingOperation) throws -> PendingConversationCreation {
        let body = try JSONDecoder().decode(PropertyConversationCreationRequest.self, from: operation.payload)
        let property = ConversationPropertyContext(
            propertyId: body.propertyId, propertyRevision: body.expectedPropertyRevision
        )
        guard operation.scope == scope(property: property),
              operation.baseRevision == String(property.propertyRevision),
              body.requestId == operation.requestID.uuidString.lowercased(),
              body.expectedWorkspaceId == workspaceID else { throw OperationJournalError.corruptRecord }
        return PendingConversationCreation(
            id: operation.requestID, requestBody: operation.payload, source: nil, property: property
        )
    }
}

private struct ConversationCreationRequest: Codable {
    let requestId: String
    let expectedWorkspaceId: String
}

private struct PropertyConversationCreationRequest: Codable {
    let requestId: String
    let expectedWorkspaceId: String
    let propertyId: String
    let expectedPropertyRevision: Int
}

private struct StoredConversationFork: Codable {
    let title: String
    let requestBody: Data
}

private struct ConversationForkRequest: Codable {
    let requestId: String
    let expectedWorkspaceId: String
    let expectedRevision: String
}

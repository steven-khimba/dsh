import Foundation

struct PendingConversationDeletion: Equatable, Identifiable {
    let id: UUID
    let conversationID: String
    let revision: String
    let title: String
    let requestBody: Data
}

struct ConversationDeletionJournal: Sendable {
    let journal: OperationJournal
    let userID: String
    let organisationID: String
    let workspaceID: String

    private static let owner = "conversation-deletion"

    func pending() async throws -> [PendingConversationDeletion] {
        try await journal.pending(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID, owner: Self.owner
        ).map(Self.decode)
    }

    func begin(_ conversation: ConversationSummary) async throws -> PendingConversationDeletion {
        let scope = scope(conversation.id)
        guard try await journal.pending(scope: scope).isEmpty else {
            throw OperationJournalError.requestIdentityConflict
        }
        let body = try JSONEncoder().encode(ConversationDeletionRequest(
            expectedRevision: conversation.revision, expectedWorkspaceId: workspaceID
        ))
        let payload = try JSONEncoder().encode(StoredDeletion(title: conversation.title, requestBody: body))
        let operation = try await journal.begin(
            scope: scope,
            requestID: UUID(),
            payload: payload,
            baseRevision: conversation.revision,
            // The owner keeps the conversation ID tombstone, so the exact request stays safe to replay.
            retryDeadline: .distantFuture
        )
        return try Self.decode(operation)
    }

    func verify(_ expected: PendingConversationDeletion) async throws -> PendingConversationDeletion {
        let scope = scope(expected.conversationID)
        guard let operation = try await journal.pending(scope: scope).first(where: { $0.requestID == expected.id }),
              case .retryExact = try await journal.decision(
                  requestID: expected.id, scope: scope, payload: operation.payload
              ),
              try Self.decode(operation) == expected else {
            throw OperationJournalError.requestIdentityConflict
        }
        return expected
    }

    func settle(_ deletion: PendingConversationDeletion) async throws {
        _ = try await verify(deletion)
        try await journal.settle(requestID: deletion.id)
    }

    private func scope(_ conversationID: String) -> OperationScope {
        OperationScope(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID,
            owner: Self.owner, resourceID: conversationID
        )
    }

    private static func decode(_ operation: PendingOperation) throws -> PendingConversationDeletion {
        let decoder = JSONDecoder()
        let stored = try decoder.decode(StoredDeletion.self, from: operation.payload)
        let body = try decoder.decode(ConversationDeletionRequest.self, from: stored.requestBody)
        guard operation.baseRevision == body.expectedRevision,
              operation.scope.workspaceID == body.expectedWorkspaceId else { throw OperationJournalError.corruptRecord }
        return PendingConversationDeletion(
            id: operation.requestID, conversationID: operation.scope.resourceID,
            revision: body.expectedRevision, title: stored.title, requestBody: stored.requestBody
        )
    }
}

private struct StoredDeletion: Codable {
    let title: String
    let requestBody: Data
}

private struct ConversationDeletionRequest: Codable {
    let expectedRevision: String
    let expectedWorkspaceId: String
}

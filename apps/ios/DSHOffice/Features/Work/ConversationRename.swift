import Foundation

protocol ConversationRenaming: Sendable {
    func renameConversation(id: String, requestBody: Data) async throws -> ConversationRenameReceipt
}

struct ConversationRenameReceipt: Decodable, Equatable {
    let id: String
    let title: String
    let revision: String
}

struct PendingConversationRename: Equatable, Identifiable {
    let id: UUID
    let conversationID: String
    let revision: String
    let title: String
    let requestBody: Data
}

enum ConversationRenameIssue {
    case retry(PendingConversationRename, String)
    case refresh(PendingConversationRename, String)
    case draft(ConversationSummary, String, String)
    case notice(String)

    var message: String {
        switch self {
        case let .retry(_, message), let .refresh(_, message), let .draft(_, _, message), let .notice(message):
            message
        }
    }
}

struct ConversationRenameJournal: Sendable {
    let journal: OperationJournal
    let userID: String
    let organisationID: String
    let workspaceID: String

    private static let owner = "conversation-rename"

    static func isValidTitle(_ title: String) -> Bool {
        title.utf16.count <= 512 && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func pending() async throws -> [PendingConversationRename] {
        try await journal.pending(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID, owner: Self.owner
        ).map(Self.decode)
    }

    func begin(_ conversation: ConversationSummary, title: String) async throws -> PendingConversationRename {
        let scope = scope(conversation.id)
        guard Self.isValidTitle(title), try await journal.pending(scope: scope).isEmpty else {
            throw OperationJournalError.requestIdentityConflict
        }
        let payload = try JSONEncoder().encode(ConversationRenameRequest(
            expectedRevision: conversation.revision, expectedWorkspaceId: workspaceID, title: title
        ))
        let operation = try await journal.begin(
            scope: scope, requestID: UUID(), payload: payload,
            baseRevision: conversation.revision, retryDeadline: .distantFuture
        )
        return try Self.decode(operation)
    }

    func verify(_ expected: PendingConversationRename) async throws -> PendingConversationRename {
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

    func settle(_ rename: PendingConversationRename) async throws {
        _ = try await verify(rename)
        try await journal.settle(requestID: rename.id)
    }

    private func scope(_ conversationID: String) -> OperationScope {
        OperationScope(
            userID: userID, organisationID: organisationID, workspaceID: workspaceID,
            owner: Self.owner, resourceID: conversationID
        )
    }

    private static func decode(_ operation: PendingOperation) throws -> PendingConversationRename {
        let body = try JSONDecoder().decode(ConversationRenameRequest.self, from: operation.payload)
        guard operation.baseRevision == body.expectedRevision, Self.isValidTitle(body.title),
              operation.scope.workspaceID == body.expectedWorkspaceId else { throw OperationJournalError.corruptRecord }
        return PendingConversationRename(
            id: operation.requestID, conversationID: operation.scope.resourceID,
            revision: body.expectedRevision, title: body.title, requestBody: operation.payload
        )
    }
}

private struct ConversationRenameRequest: Codable {
    let expectedRevision: String
    let expectedWorkspaceId: String
    let title: String
}

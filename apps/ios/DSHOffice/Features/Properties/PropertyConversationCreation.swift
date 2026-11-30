import Foundation

extension WorkModel {
    var pendingPropertyConversations: [PendingConversationCreation] {
        pendingCreations.filter { $0.property != nil }
    }

    var canCreatePropertyConversation: Bool {
        supportsPropertyConversationCreation && !isLoading && !isMutatingConversation
            && creationRecoveryFailure == nil
    }

    func createPropertyConversation(propertyId: String, revision: Int) async -> ConversationSummary? {
        guard supportsPropertyConversationCreation, !isLoading, !isMutatingConversation,
              creationRecoveryFailure == nil else { return nil }
        let property = ConversationPropertyContext(propertyId: propertyId, propertyRevision: revision)
        return await performCreation { journal in
            if let pending = try await journal.pendingProperties().first(where: { $0.property == property }) {
                return try await journal.verify(pending)
            }
            return try await journal.beginProperty(property)
        }
    }

    func verifyPropertyContext(propertyId: String, revision: Int) async throws {
        guard let service = repository as? any PropertyConversationCreating else {
            throw APIClientError.invalidResponse
        }
        try await service.verifyPropertyContext(propertyId: propertyId, revision: revision)
    }
}

import Foundation
import Observation

@MainActor
@Observable
final class WorkModel {
    let repository: any ConversationServing & ConversationHistoryServing
    let resultRepository: (any ConversationResultServing)?
    private let composeRepository: (any ConversationComposeServing)?
    private let deletionJournal: ConversationDeletionJournal?
    private let renameJournal: ConversationRenameJournal?
    private let creationJournal: ConversationCreationJournal?
    private var composeModels: [String: ConversationComposeModel] = [:]
    private var deletedConversationIDs: Set<String> = []
    private var proposedRenameTitles: [String: String] = [:]
    var conversations: [ConversationSummary] = []
    var nextCursor: String?
    var isLoading = false
    var failure: String?
    var searchText = "" {
        didSet {
            guard searchText != oldValue else { return }
            listGeneration += 1
            (isLoading, failure, failedLoadingMore) = (false, nil, false)
        }
    }
    private(set) var deletingConversationID: String?
    private(set) var pendingDeletions: [PendingConversationDeletion] = []
    private(set) var deletionRecoveryFailure: String?
    var deletionIssue: ConversationDeletionIssue?
    private(set) var renamingConversationID: String?
    private(set) var pendingRenames: [PendingConversationRename] = []
    private(set) var renameRecoveryFailure: String?
    var renameIssue: ConversationRenameIssue?
    private(set) var isCreatingConversation = false
    private(set) var pendingCreations: [PendingConversationCreation] = []
    private(set) var creationRecoveryFailure: String?
    var creationIssue: ConversationCreationIssue?
    let newChatDraft: NewChatDraft
    var isOpeningNewChat: Bool { newChatDraft.isOpening }
    private(set) var isNewChatCreationIssue = false
    var hasLoaded = false
    var activeSearchQuery = ""
    var listGeneration = 0
    var failedLoadingMore = false

    init(
        repository: any ConversationServing & ConversationHistoryServing,
        composeRepository: (any ConversationComposeServing)? = nil,
        deletionJournal: ConversationDeletionJournal? = nil,
        renameJournal: ConversationRenameJournal? = nil,
        creationJournal: ConversationCreationJournal? = nil,
        resultRepository: (any ConversationResultServing)? = nil
    ) {
        self.repository = repository
        self.composeRepository = composeRepository
        self.deletionJournal = deletionJournal
        self.renameJournal = renameJournal
        self.creationJournal = creationJournal
        self.resultRepository = resultRepository
        newChatDraft = NewChatDraft(storage: composeRepository as? any NewChatDraftStoring)
    }

    func composeModel(for conversationID: String, sourceRevision: String? = nil) -> ConversationComposeModel? {
        guard let composeRepository, deletingConversationID != conversationID,
              !deletedConversationIDs.contains(conversationID) else { return nil }
        if let existing = composeModels[conversationID] {
            existing.updateSourceRevision(sourceRevision)
            return existing
        }
        let model = ConversationComposeModel(
            conversationID: conversationID,
            sourceRevision: sourceRevision,
            service: composeRepository
        )
        composeModels[conversationID] = model
        return model
    }

    func load() async {
        guard !isMutatingConversation else { return }
        listGeneration += 1
        let generation = listGeneration
        isLoading = true
        (failure, failedLoadingMore) = (nil, false)
        defer { if listGeneration == generation { isLoading = false } }
        await discoverDeletions()
        await discoverRenames()
        await discoverCreation()
        guard listGeneration == generation, !Task.isCancelled else { return }
        await replaceConversationList(generation: generation)
    }

    var showsInitialEmptyState: Bool {
        hasLoaded && !isSearchPending && normalizedSearchQuery.isEmpty && conversations.isEmpty && nextCursor == nil
            && failure == nil && !isLoading
            && pendingDeletions.isEmpty && deletionRecoveryFailure == nil && pendingRenames.isEmpty
            && renameRecoveryFailure == nil && pendingCreations.isEmpty && creationRecoveryFailure == nil
    }

    var isMutatingConversation: Bool {
        deletingConversationID != nil || renamingConversationID != nil || isCreatingConversation
    }

    func canDeleteConversation(_ id: String) -> Bool {
        repository is any ConversationDeleting && deletionJournal != nil && deletionRecoveryFailure == nil
            && !pendingDeletions.contains { $0.conversationID == id }
            && !pendingRenames.contains { $0.conversationID == id }
            && !pendingForks.contains { $0.source?.id == id }
    }

    func deleteConversation(_ conversation: ConversationSummary) async {
        guard canDeleteConversation(conversation.id) else { return }
        await performDeletion(conversationID: conversation.id) { journal in
            try await journal.begin(conversation)
        }
    }

    func offerDeletionRetry(_ deletion: PendingConversationDeletion) {
        guard !isLoading, !isMutatingConversation else { return }
        deletionIssue = .retry(deletion, "Retry deleting “\(deletion.title)” using the original confirmation?")
    }

    func retryDeletion(_ deletion: PendingConversationDeletion) async {
        await performDeletion(conversationID: deletion.conversationID) { journal in
            try await journal.verify(deletion)
        }
    }

    private func discoverDeletions() async {
        guard let deletionJournal else { return }
        do {
            pendingDeletions = try await deletionJournal.pending()
            deletionRecoveryFailure = nil
        } catch {
            deletionRecoveryFailure = "Pending deletions could not be read securely. Refresh Work to try again."
        }
    }

    private func performDeletion(
        conversationID: String,
        prepare: (ConversationDeletionJournal) async throws -> PendingConversationDeletion
    ) async {
        guard !isLoading, !isMutatingConversation,
              let deletionJournal, let service = repository as? any ConversationDeleting else { return }
        let composer = composeModels[conversationID]
        guard composer?.isSending != true else {
            deletionIssue = .notice("Wait for the message to finish before deleting this conversation.")
            return
        }
        deletingConversationID = conversationID
        deletionIssue = nil
        composer?.isDeletionPending = true
        defer {
            deletingConversationID = nil
            composer?.isDeletionPending = false
        }
        let deletion: PendingConversationDeletion
        do { deletion = try await prepare(deletionJournal) }
        catch {
            await discoverDeletions()
            deletionIssue = .notice("The deletion could not be saved or verified on this iPhone. No request was sent.")
            return
        }
        if !pendingDeletions.contains(deletion) { pendingDeletions.append(deletion) }
        do { try await service.deleteConversation(id: conversationID, requestBody: deletion.requestBody) }
        catch {
            await handleDeletionFailure(error, deletion: deletion)
            return
        }
        deletedConversationIDs.insert(conversationID)
        conversations.removeAll { $0.id == conversationID }
        proposedRenameTitles.removeValue(forKey: conversationID)
        composeModels.removeValue(forKey: conversationID)
        await composer?.retireAfterDeletion()
        do {
            try await composeRepository?.clearDeletedConversation(conversationID: conversationID)
            try await settleDeletion(deletion)
        } catch {
            deletionIssue = .retry(deletion, "The conversation was deleted. Retry to finish cleanup on this iPhone.")
        }
    }

    private func handleDeletionFailure(_ error: Error, deletion: PendingConversationDeletion) async {
        let issue = ConversationDeletionIssue(error: error, deletion: deletion)
        if case .refresh = issue {
            do { try await settleDeletion(deletion) }
            catch {
                deletionIssue = .retry(deletion, "The request was rejected, but its saved record could not be cleared.")
                return
            }
        }
        deletionIssue = issue
    }

    private func settleDeletion(_ deletion: PendingConversationDeletion) async throws {
        try await deletionJournal?.settle(deletion)
        pendingDeletions.removeAll { $0.id == deletion.id }
    }

}

extension WorkModel {
    func canRenameConversation(_ id: String) -> Bool {
        repository is any ConversationRenaming && renameJournal != nil && renameRecoveryFailure == nil
            && !pendingRenames.contains { $0.conversationID == id }
            && !pendingDeletions.contains { $0.conversationID == id }
            && !pendingForks.contains { $0.source?.id == id }
    }

    func proposedRenameTitle(for conversationID: String) -> String? {
        proposedRenameTitles[conversationID]
    }

    func refreshConversationForRename(_ rename: PendingConversationRename) async -> ConversationSummary? {
        guard !isLoading, !isMutatingConversation else { return nil }
        proposedRenameTitles[rename.conversationID] = rename.title
        renameIssue = nil
        listGeneration += 1
        let generation = listGeneration
        let current = await refreshConversation(rename.conversationID, generation: generation)
        guard generation == listGeneration, !Task.isCancelled else { return nil }
        if let current { return current }
        renameIssue = .refresh(rename, "Could not refresh this conversation. Your proposed title is still available.")
        return nil
    }

    func renameConversation(_ conversation: ConversationSummary, title: String) async {
        guard canRenameConversation(conversation.id), !isLoading, !isMutatingConversation else {
            renameIssue = .draft(conversation, title, "Wait for Work to finish its current action before saving.")
            return
        }
        guard ConversationRenameJournal.isValidTitle(title) else { return }
        await performRename(
            conversationID: conversation.id,
            prepareFailure: .draft(conversation, title, "The title change could not be saved on this iPhone.")
        ) { journal in
            try await journal.begin(conversation, title: title)
        }
    }

    func offerRenameRetry(_ rename: PendingConversationRename) {
        guard !isLoading, !isMutatingConversation else { return }
        renameIssue = .retry(rename, "Retry saving “\(rename.title)” with the original confirmation?")
    }

    func retryRename(_ rename: PendingConversationRename) async {
        await performRename(
            conversationID: rename.conversationID,
            prepareFailure: .notice("The saved title change could not be verified on this iPhone.")
        ) { journal in
            try await journal.verify(rename)
        }
    }

    private func discoverRenames() async {
        guard let renameJournal else { return }
        do {
            pendingRenames = try await renameJournal.pending()
            renameRecoveryFailure = nil
        } catch {
            renameRecoveryFailure = "Pending title changes could not be read securely. Refresh Work to try again."
        }
    }

    private func performRename(
        conversationID: String,
        prepareFailure: ConversationRenameIssue,
        prepare: (ConversationRenameJournal) async throws -> PendingConversationRename
    ) async {
        guard !isLoading, !isMutatingConversation,
              let renameJournal, let service = repository as? any ConversationRenaming else { return }
        renamingConversationID = conversationID
        renameIssue = nil
        defer { renamingConversationID = nil }
        let rename: PendingConversationRename
        do { rename = try await prepare(renameJournal) }
        catch {
            await discoverRenames()
            renameIssue = prepareFailure
            return
        }
        if !pendingRenames.contains(rename) { pendingRenames.append(rename) }
        let refreshUnlistedMatch: Bool
        do {
            let receipt = try await service.renameConversation(id: conversationID, requestBody: rename.requestBody)
            refreshUnlistedMatch = try applyRename(receipt, request: rename)
        } catch {
            await handleRenameFailure(error, rename: rename)
            return
        }
        do { try await settleRename(rename) }
        catch {
            renameIssue = .retry(rename, "The title was saved. Retry to clear the saved request on this iPhone.")
        }
        if refreshUnlistedMatch, !isSearchPending, !activeSearchQuery.isEmpty {
            listGeneration += 1
            _ = await refreshConversation(conversationID, generation: listGeneration)
        }
    }

    private func applyRename(_ receipt: ConversationRenameReceipt, request: PendingConversationRename) throws -> Bool {
        guard receipt.id == request.conversationID, let revision = Int(receipt.revision),
              let expected = Int(request.revision), revision > expected,
              ConversationRenameJournal.isValidTitle(receipt.title), receipt.title.utf8.count <= 80 else {
            throw APIClientError.invalidResponseBody
        }
        proposedRenameTitles.removeValue(forKey: receipt.id)
        guard let index = conversations.firstIndex(where: { $0.id == receipt.id }) else {
            composeModels[receipt.id]?.updateSourceRevision(receipt.revision)
            return !activeSearchQuery.isEmpty && conversationTitleMatches(receipt.title, query: activeSearchQuery)
        }
        let previous = conversations[index]
        guard (Int(previous.revision) ?? 0) <= revision else { return false }
        conversations[index] = ConversationSummary(
            id: previous.id, title: receipt.title, createdAt: previous.createdAt,
            eventCount: revision, revision: receipt.revision
        )
        if !activeSearchQuery.isEmpty,
           !conversationTitleMatches(receipt.title, query: activeSearchQuery) {
            conversations.remove(at: index)
        }
        composeModels[receipt.id]?.updateSourceRevision(receipt.revision)
        return false
    }

    private func handleRenameFailure(_ error: Error, rename: PendingConversationRename) async {
        let retryMessage = "The title change could not be confirmed. Retry the original request."
        guard case let APIClientError.server(status, envelope) = error else {
            renameIssue = .retry(rename, retryMessage)
            return
        }
        let issue: ConversationRenameIssue
        switch (status, envelope.code) {
        case (409, "workspace_changed"):
            renameIssue = .notice("Reopen the original workspace to review the saved title change.")
            return
        case (409, "revision_conflict"), (404, "conversation_unavailable"):
            proposedRenameTitles[rename.conversationID] = rename.title
            issue = .refresh(rename, envelope.message)
        case (400, "invalid_title"):
            if let current = conversations.first(where: { $0.id == rename.conversationID }) {
                issue = .draft(current, rename.title, envelope.message)
            } else {
                proposedRenameTitles[rename.conversationID] = rename.title
                issue = .refresh(rename, envelope.message)
            }
        case (409, "conversation_history_limit"):
            issue = .notice(envelope.message)
        default:
            renameIssue = .retry(rename, envelope.message)
            return
        }
        do { try await settleRename(rename) }
        catch {
            renameIssue = .retry(rename, "The request was rejected, but its saved record could not be cleared.")
            return
        }
        renameIssue = issue
    }

    private func settleRename(_ rename: PendingConversationRename) async throws {
        try await renameJournal?.settle(rename)
        pendingRenames.removeAll { $0.id == rename.id }
    }
}

extension WorkModel {
    var supportsConversationCreation: Bool { repository is any ConversationCreating && creationJournal != nil }
    var supportsPropertyConversationCreation: Bool {
        repository is any PropertyConversationCreating && creationJournal != nil
    }
    var pendingCreation: PendingConversationCreation? {
        pendingCreations.first { $0.source == nil && $0.property == nil }
    }
    var pendingForks: [PendingConversationCreation] { pendingCreations.filter { $0.source != nil } }

    var canCreateConversation: Bool {
        supportsConversationCreation && !isLoading && !isMutatingConversation
            && pendingCreation == nil && creationRecoveryFailure == nil
    }
    func createConversation() async -> ConversationSummary? {
        guard canCreateConversation else { return nil }
        return await performCreation { journal in try await journal.begin() }
    }

    func canForkConversation(_ conversation: ConversationSummary) -> Bool {
        repository is any ConversationForking && creationJournal != nil && creationRecoveryFailure == nil
            && conversation.eventCount > 0 && !pendingForks.contains { $0.source?.id == conversation.id }
            && !pendingDeletions.contains { $0.conversationID == conversation.id }
            && !pendingRenames.contains { $0.conversationID == conversation.id }
    }

    func forkConversation(_ conversation: ConversationSummary) async -> ConversationSummary? {
        guard canForkConversation(conversation) else { return nil }
        return await performCreation { journal in try await journal.beginFork(conversation) }
    }

    func refreshConversationForFork(_ source: ConversationForkSource) async -> ConversationSummary? {
        guard !isLoading, !isMutatingConversation else { return nil }
        creationIssue = nil
        isNewChatCreationIssue = false
        listGeneration += 1
        let generation = listGeneration
        let current = await refreshConversation(source.id, generation: generation)
        guard generation == listGeneration, !Task.isCancelled else { return nil }
        if let current, canForkConversation(current) { return current }
        creationIssue = .notice("The source conversation is unavailable for forking. Reopen it in Work to review it.")
        return nil
    }

    func offerCreationRetry(_ creation: PendingConversationCreation) {
        guard !isLoading, !isMutatingConversation else { return }
        isNewChatCreationIssue = false
        creationIssue = .retry(creation, "Retry the saved request to open the same conversation.")
    }

    func retryCreation(_ creation: PendingConversationCreation) async -> ConversationSummary? {
        await performCreation { journal in try await journal.verify(creation) }
    }

    func discoverCreation() async {
        guard let creationJournal else { return }
        do {
            let pendingNew = try await creationJournal.pending()
            let pendingForks = try await creationJournal.pendingForks()
            let pendingProperties = try await creationJournal.pendingProperties()
            pendingCreations = pendingForks + pendingProperties + (pendingNew.map { [$0] } ?? [])
            creationRecoveryFailure = nil
        } catch {
            creationRecoveryFailure = "The saved conversation request could not be read. Refresh Work to try again."
        }
    }

    func performCreation(
        transferDraft: Bool = false,
        prepare: (ConversationCreationJournal) async throws -> PendingConversationCreation
    ) async -> ConversationSummary? {
        guard !isLoading, !isMutatingConversation, let creationJournal else { return nil }
        isCreatingConversation = true
        creationIssue = nil
        isNewChatCreationIssue = transferDraft
        defer { isCreatingConversation = false }
        let creation: PendingConversationCreation
        do { creation = try await prepare(creationJournal) }
        catch {
            await discoverCreation()
            creationIssue = .notice("The conversation request could not be saved or verified on this iPhone.")
            return nil
        }
        if !pendingCreations.contains(creation) { pendingCreations.append(creation) }

        let confirmed: ConversationSummary
        do {
            let receipt = try await sendCreation(creation)
            guard creation.accepts(receipt), !deletedConversationIDs.contains(receipt.id) else {
                throw APIClientError.invalidResponseBody
            }
            confirmed = applyCreation(receipt)
        } catch {
            await handleCreationFailure(error, creation: creation, journal: creationJournal)
            return nil
        }

        if transferDraft, !(await transferNewChatDraft(to: confirmed, creation: creation)) { return nil }

        do {
            try await settleCreation(creation, journal: creationJournal)
        } catch {
            // Leave the exact request visible in Work for later cleanup.
        }
        return confirmed
    }

    private func applyCreation(_ receipt: ConversationSummary) -> ConversationSummary {
        guard activeSearchQuery.isEmpty || conversationTitleMatches(receipt.title, query: activeSearchQuery) else {
            return receipt
        }
        if let index = conversations.firstIndex(where: { $0.id == receipt.id }) {
            if conversations[index].eventCount > receipt.eventCount { return conversations[index] }
            conversations[index] = receipt
        } else {
            let position = conversations.firstIndex { $0.createdAt < receipt.createdAt } ?? conversations.endIndex
            conversations.insert(receipt, at: position)
        }
        return receipt
    }

    private func sendCreation(_ creation: PendingConversationCreation) async throws -> ConversationSummary {
        if let source = creation.source, let service = repository as? any ConversationForking {
            return try await service.forkConversation(sourceID: source.id, requestBody: creation.requestBody)
        }
        if creation.source == nil, creation.property != nil,
           let service = repository as? any PropertyConversationCreating {
            return try await service.createPropertyConversation(requestBody: creation.requestBody)
        }
        if creation.source == nil, let service = repository as? any ConversationCreating {
            return try await service.createConversation(requestBody: creation.requestBody)
        }
        throw APIClientError.invalidResponse
    }

    private func handleCreationFailure(
        _ error: Error, creation: PendingConversationCreation, journal: ConversationCreationJournal
    ) async {
        guard case let APIClientError.server(status, envelope) = error else {
            creationIssue = .retry(creation, "The conversation could not be confirmed. Retry the original request.")
            return
        }
        let issue: ConversationCreationIssue
        switch (status, envelope.code, creation.source) {
        case (410, "conversation_deleted", _), (404, "conversation_unavailable", .some(_)),
             (409, "fork_unavailable", .some(_)):
            issue = .notice(envelope.message)
        case let (409, "revision_conflict", .some(source)):
            issue = .refreshFork(source, envelope.message)
        case (409, "workspace_changed", _):
            creationIssue = .notice("Reopen the original workspace to review the saved conversation request.")
            return
        case (409, "property_context_changed", _) where creation.property != nil:
            issue = .notice(envelope.message)
        default:
            creationIssue = .retry(creation, envelope.message)
            return
        }
        do {
            try await settleCreation(creation, journal: journal)
            creationIssue = issue
        } catch {
            creationIssue = .retry(creation, "The saved request could not be cleared after rejection.")
        }
    }

    private func settleCreation(
        _ creation: PendingConversationCreation, journal: ConversationCreationJournal
    ) async throws {
        try await journal.settle(creation)
        pendingCreations.removeAll { $0.id == creation.id }
    }
}

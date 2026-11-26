import Foundation

extension WorkModel {
    static func message(for error: Error) -> String {
        if error as? ConversationRepositoryError == .workspaceChanged {
            return "Your private workspace changed. Reopen Reagent to continue."
        }
        if let apiError = error as? APIClientError, case let .server(_, envelope) = apiError {
            return envelope.message
        }
        return "Conversations could not be loaded."
    }

    func quarantineConversationsIfWorkspaceChanged(_ error: Error) {
        guard error as? ConversationRepositoryError == .workspaceChanged else { return }
        conversations = []
        nextCursor = nil
        activeSearchQuery = normalizedSearchQuery
        hasLoaded = true
        failedLoadingMore = false
    }

    func search() async {
        while isMutatingConversation {
            do { try await Task.sleep(for: .milliseconds(50)) }
            catch { return }
        }
        listGeneration += 1
        let generation = listGeneration
        isLoading = true
        failure = nil
        failedLoadingMore = false
        defer { if listGeneration == generation { isLoading = false } }
        await replaceConversationList(generation: generation)
    }

    func replaceConversationList(generation: Int) async {
        let query = normalizedSearchQuery
        do {
            let page = query.isEmpty
                ? try await repository.conversations(cursor: nil)
                : ConversationPage(items: try await repository.conversations(matchingTitle: query), nextCursor: nil)
            guard listGeneration == generation, normalizedSearchQuery == query, !Task.isCancelled else { return }
            conversations = page.items
            nextCursor = page.nextCursor
            activeSearchQuery = query
            hasLoaded = true
        } catch {
            if Task.isCancelled || error is CancellationError { return }
            guard listGeneration == generation else { return }
            quarantineConversationsIfWorkspaceChanged(error)
            failure = Self.message(for: error)
        }
    }

    func loadMore() async {
        guard !isLoading, !isMutatingConversation, normalizedSearchQuery.isEmpty,
              activeSearchQuery.isEmpty, let cursor = nextCursor else { return }
        let generation = listGeneration
        isLoading = true
        failure = nil
        failedLoadingMore = false
        defer { if listGeneration == generation { isLoading = false } }
        do {
            let page = try await repository.conversations(cursor: cursor)
            guard listGeneration == generation, normalizedSearchQuery.isEmpty, !Task.isCancelled else { return }
            let existing = Set(conversations.map(\.id))
            conversations.append(contentsOf: page.items.filter { !existing.contains($0.id) })
            nextCursor = page.nextCursor
        } catch {
            if Task.isCancelled || error is CancellationError { return }
            guard listGeneration == generation else { return }
            quarantineConversationsIfWorkspaceChanged(error)
            failedLoadingMore = error as? ConversationRepositoryError != .workspaceChanged
            failure = Self.message(for: error)
        }
    }

    func retryConversationLoad() async {
        if failedLoadingMore { await loadMore() }
        else { await search() }
    }

    func refreshConversation(_ id: String, generation: Int) async -> ConversationSummary? {
        isLoading = true
        failure = nil
        failedLoadingMore = false
        defer { if listGeneration == generation { isLoading = false } }
        var seenCursors: Set<String> = []
        var cursor: String?
        do {
            // The workspace owner exposes at most 500 conversations in 50-item pages.
            for _ in 0..<10 {
                let page = try await repository.conversations(cursor: cursor)
                guard listGeneration == generation, !Task.isCancelled else { return nil }
                if let match = page.items.first(where: { $0.id == id }) {
                    reconcileRefreshedConversation(match)
                    return match
                }
                guard let next = page.nextCursor, seenCursors.insert(next).inserted else { return nil }
                cursor = next
            }
        } catch {
            guard listGeneration == generation, !Task.isCancelled, !(error is CancellationError) else { return nil }
            quarantineConversationsIfWorkspaceChanged(error)
            failure = Self.message(for: error)
        }
        return nil
    }

    private func reconcileRefreshedConversation(_ conversation: ConversationSummary) {
        let matchesSearch = conversationTitleMatches(conversation.title, query: activeSearchQuery)
        if let index = conversations.firstIndex(where: { $0.id == conversation.id }) {
            if activeSearchQuery.isEmpty || matchesSearch { conversations[index] = conversation }
            else { conversations.remove(at: index) }
        } else if !activeSearchQuery.isEmpty, matchesSearch {
            let index = conversations.firstIndex { row in
                if conversation.createdAt != row.createdAt { return conversation.createdAt > row.createdAt }
                return conversation.id.localizedCompare(row.id) == .orderedDescending
            } ?? conversations.endIndex
            conversations.insert(conversation, at: index)
        }
    }

    var hasLoadedConversations: Bool { hasLoaded }
    var shouldDebounceSearch: Bool { hasLoaded || !normalizedSearchQuery.isEmpty }
    var displayedConversations: [ConversationSummary] {
        isSearchPending ? [] : conversations
    }
    var isSearchPending: Bool {
        normalizedSearchQuery != activeSearchQuery
    }
    var showsSearchProgress: Bool {
        isSearchPending && failure == nil
    }
    var canLoadMore: Bool { nextCursor != nil && normalizedSearchQuery.isEmpty && activeSearchQuery.isEmpty }
    var normalizedSearchQuery: String { searchText.trimmingCharacters(in: .whitespacesAndNewlines) }
    var showsEmptySearchState: Bool {
        hasLoaded && normalizedSearchQuery == activeSearchQuery && !activeSearchQuery.isEmpty
            && conversations.isEmpty && failure == nil && !isLoading
    }
}

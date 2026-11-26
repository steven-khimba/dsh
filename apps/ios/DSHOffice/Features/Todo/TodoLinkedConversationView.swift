import SwiftUI

protocol TodoLinkedConversationServing: Sendable {
    func linkedConversations(task: TodoTask) async throws -> [ConversationSummary]
}

struct TodoLinkedConversationResponse: Decodable {
    let items: [ConversationSummary]
}

struct TodoLinkedConversationView: View {
    let task: TodoTask
    let conversationID: String
    let owner: any TodoLinkedConversationServing
    let workModel: WorkModel
    @State private var state = LinkedConversationState.loading

    var body: some View {
        Group {
            switch state {
            case .loading:
                ProgressView("Checking linked conversation…")
            case let .failed(failure):
                ContentUnavailableView {
                    Label("Conversation unavailable", systemImage: "lock")
                } description: {
                    Text(failure.message)
                } actions: {
                    if failure.retryable {
                        Button("Try again") { Task { await load() } }
                    }
                }
            case let .loaded(conversation):
                ConversationHistoryView(
                    model: ConversationHistoryModel(
                        conversation: conversation,
                        repository: workModel.repository
                    ),
                    composeModel: workModel.composeModel(
                        for: conversation.id,
                        sourceRevision: conversation.revision
                    ),
                    resultRepository: workModel.resultRepository
                )
            }
        }
        .navigationTitle("Linked conversation")
        .task { await load() }
    }

    private func load() async {
        state = .loading
        do {
            let conversations = try await owner.linkedConversations(task: task)
            guard let conversation = conversations.first(where: { $0.id == conversationID }) else {
                throw TodoLinkedConversationError.unavailable
            }
            try Task.checkCancellation()
            state = .loaded(conversation)
        } catch {
            guard !Task.isCancelled else { return }
            state = .failed(todoLinkedConversationFailure(
                error,
                fallback: "This conversation is no longer linked or available. Refresh To-Do and open it again."
            ))
        }
    }
}

private enum LinkedConversationState {
    case loading
    case loaded(ConversationSummary)
    case failed(TodoLinkedConversationFailure)
}

private enum TodoLinkedConversationError: Error {
    case unavailable
}

enum TodoLinkedConversationResponseError: Error, Equatable {
    case invalidOwnerResponse
}

struct TodoLinkedConversationFailure {
    let message: String
    let retryable: Bool
}

func todoLinkedConversationFailure(_ error: Error, fallback: String) -> TodoLinkedConversationFailure {
    if let apiError = error as? APIClientError,
       case let .server(_, envelope) = apiError,
       ["revision_conflict", "workspace_changed"].contains(envelope.code) {
        return TodoLinkedConversationFailure(
            message: "The to-do or private workspace changed. Close it, refresh To-Do and open it again.",
            retryable: false
        )
    }
    return TodoLinkedConversationFailure(
        message: featureErrorMessage(error, fallback: fallback),
        retryable: !(error is TodoLinkedConversationError)
    )
}

import Foundation

extension TodoModel {
    func refreshConversationLaunchRecovery() async {
        guard let owner = conversationLaunchService else { return }
        conversationLaunchRecoveryGeneration += 1
        let generation = conversationLaunchRecoveryGeneration
        do {
            let pending = try await owner.pendingConversationLaunches()
            guard !Task.isCancelled,
                  conversationLaunchRecoveryGeneration == generation else { return }
            pendingConversationLaunches = pending
            conversationLaunchRecoveryError = nil
        } catch {
            guard !Task.isCancelled,
                  conversationLaunchRecoveryGeneration == generation else { return }
            conversationLaunchRecoveryError = "Pending conversation starts could not be checked."
        }
    }

    func launchConversation(
        for task: TodoTask,
        propertyID: String?
    ) async -> TodoConversationLaunchResult? {
        guard !task.archived,
              launchingConversationTaskID == nil,
              conversationLaunchRecoveryError == nil,
              !pendingConversationLaunches.contains(where: { $0.taskID == task.id }),
              let owner = conversationLaunchService else { return nil }
        launchingConversationTaskID = task.id
        conversationLaunchError = nil
        defer { launchingConversationTaskID = nil }
        do {
            let result = try await owner.launchConversation(for: task, propertyID: propertyID)
            guard validLaunch(result, expectedRevision: task.revision) else {
                throw TodoConversationLaunchError.invalidOwnerResponse
            }
            invalidateConversationLaunchRecovery()
            pendingConversationLaunches.removeAll { $0.taskID == task.id }
            return result
        } catch {
            await refreshConversationLaunchRecovery()
            conversationLaunchError = conversationLaunchMessage(error)
            return nil
        }
    }

    func retryConversationLaunch(
        _ pending: PendingTodoConversationLaunch
    ) async -> TodoConversationLaunchResult? {
        guard pending.retryable,
              launchingConversationTaskID == nil,
              let owner = conversationLaunchService else { return nil }
        launchingConversationTaskID = pending.taskID
        conversationLaunchError = nil
        defer { launchingConversationTaskID = nil }
        do {
            let result = try await owner.retryConversationLaunch(pending)
            guard validLaunch(result, expectedRevision: pending.expectedRevision) else {
                throw TodoConversationLaunchError.invalidOwnerResponse
            }
            invalidateConversationLaunchRecovery()
            pendingConversationLaunches.removeAll { $0.id == pending.id }
            return result
        } catch {
            await refreshConversationLaunchRecovery()
            conversationLaunchError = conversationLaunchMessage(error)
            return nil
        }
    }

    func discardPendingConversationLaunch(_ pending: PendingTodoConversationLaunch) async {
        guard launchingConversationTaskID == nil,
              let owner = conversationLaunchService else { return }
        launchingConversationTaskID = pending.taskID
        conversationLaunchError = nil
        defer { launchingConversationTaskID = nil }
        do {
            try await owner.discardPendingConversationLaunch(pending)
            pendingConversationLaunches.removeAll { $0.id == pending.id }
            await refreshList()
        } catch {
            conversationLaunchError = todoErrorMessage(
                error,
                fallback: "The reviewed conversation request could not be removed. Try again."
            )
        }
    }

    private func validLaunch(_ result: TodoConversationLaunchResult, expectedRevision: Int) -> Bool {
        expectedRevision < Int.max
            && result.taskRevision >= expectedRevision + 1
            && !result.conversation.id.isEmpty
            && !result.conversation.revision.isEmpty
    }

    private func invalidateConversationLaunchRecovery() {
        conversationLaunchRecoveryGeneration += 1
    }

    private func conversationLaunchMessage(_ error: Error) -> String {
        if let error = error as? TodoConversationLaunchError {
            switch error {
            case .earlierLaunchNeedsReview:
                return "Review the earlier conversation request before starting another."
            case .invalidContext:
                return "The to-do or its property options changed. Refresh To-Do and try again."
            case .invalidOwnerResponse:
                return "The conversation start could not be verified. Review Work and To-Do before retrying."
            case .retryWindowExpired:
                return "This request can no longer be retried safely. Review Work and To-Do, then remove it."
            case .uncertain:
                return "The conversation start could not be confirmed. Retry only the saved exact request."
            }
        }
        return todoErrorMessage(error, fallback: "The conversation could not be started. Try again.")
    }
}

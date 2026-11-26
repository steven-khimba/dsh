import Foundation

extension TodoModel {
    func loadAssistantChanges() async {
        guard let owner = assistantChangesService else {
            assistantChangesError = "Recent assistant changes are unavailable in this workspace."
            return
        }
        assistantChangesGeneration += 1
        let generation = assistantChangesGeneration
        loadingAssistantChanges = true
        loadingMoreAssistantChanges = false
        assistantChangesError = nil
        defer { if assistantChangesGeneration == generation { loadingAssistantChanges = false } }
        await refreshAssistantUndoRecovery(using: owner, generation: generation)
        guard !Task.isCancelled, assistantChangesGeneration == generation else { return }
        do {
            let page = try await owner.assistantChanges(cursor: nil)
            guard !Task.isCancelled, assistantChangesGeneration == generation else { return }
            assistantChanges = page.changes
            assistantChangesNextCursor = page.nextCursor
        } catch {
            guard !Task.isCancelled, assistantChangesGeneration == generation else { return }
            assistantChangesError = todoErrorMessage(
                error,
                fallback: "Recent assistant changes could not be loaded. Try again."
            )
        }
    }

    func loadMoreAssistantChanges() async {
        guard let owner = assistantChangesService,
              let cursor = assistantChangesNextCursor,
              !loadingAssistantChanges,
              !loadingMoreAssistantChanges else { return }
        let generation = assistantChangesGeneration
        loadingMoreAssistantChanges = true
        assistantChangesError = nil
        defer {
            if assistantChangesGeneration == generation { loadingMoreAssistantChanges = false }
        }
        do {
            let page = try await owner.assistantChanges(cursor: cursor)
            guard !Task.isCancelled, assistantChangesGeneration == generation else { return }
            let known = Set(assistantChanges.map(\.id))
            assistantChanges.append(contentsOf: page.changes.filter { !known.contains($0.id) })
            assistantChangesNextCursor = page.nextCursor
        } catch {
            guard !Task.isCancelled, assistantChangesGeneration == generation else { return }
            if case let APIClientError.server(_, envelope) = error,
               envelope.code == "pagination_stale" {
                await loadAssistantChanges()
            } else {
                assistantChangesError = todoErrorMessage(
                    error,
                    fallback: "More assistant changes could not be loaded. Try again."
                )
            }
        }
    }

    func undoAssistantChange(_ change: TodoAssistantChange) async {
        guard change.undoable,
              changingAssistantReceiptID == nil,
              let owner = assistantChangesService else { return }
        changingAssistantReceiptID = change.receiptId
        assistantUndoError = nil
        assistantUndoStatus = nil
        defer { changingAssistantReceiptID = nil }
        do {
            let receipt = try await owner.undoAssistantChange(change)
            guard receipt.undone,
                  receipt.receiptId == change.receiptId,
                  receipt.taskId == change.taskId,
                  receipt.afterRevision == change.afterRevision else {
                await refreshAssistantUndoRecovery(using: owner)
                assistantUndoError = acknowledgementMismatchMessage
                return
            }
            pendingAssistantUndos.removeAll { $0.receiptID == change.receiptId }
            invalidateAssistantChangesLoad()
            removeAssistantChange(
                receiptID: change.receiptId,
                taskID: change.taskId,
                afterRevision: change.afterRevision
            )
            assistantUndoStatus = "Undo confirmed for “\(change.title)”."
            await refreshAfterAssistantUndo()
        } catch {
            await refreshAssistantUndoRecovery(using: owner)
            assistantUndoError = assistantUndoMessage(error)
            if assistantUndoSettled(error) { await refreshAfterAssistantUndo() }
        }
    }

    func retryAssistantUndo(_ pending: PendingTodoAssistantUndo) async {
        guard pending.retryable,
              changingAssistantReceiptID == nil,
              let owner = assistantChangesService else { return }
        changingAssistantReceiptID = pending.receiptID
        assistantUndoError = nil
        assistantUndoStatus = nil
        defer { changingAssistantReceiptID = nil }
        do {
            let receipt = try await owner.retryAssistantUndo(pending)
            guard receipt.undone,
                  receipt.receiptId == pending.receiptID,
                  receipt.taskId == pending.taskID,
                  receipt.afterRevision == pending.afterRevision else {
                await refreshAssistantUndoRecovery(using: owner)
                assistantUndoError = acknowledgementMismatchMessage
                return
            }
            pendingAssistantUndos.removeAll { $0.id == pending.id }
            invalidateAssistantChangesLoad()
            removeAssistantChange(
                receiptID: pending.receiptID,
                taskID: pending.taskID,
                afterRevision: pending.afterRevision
            )
            assistantUndoStatus = "Undo confirmed for “\(pending.title)”."
            await refreshAfterAssistantUndo()
        } catch {
            await refreshAssistantUndoRecovery(using: owner)
            assistantUndoError = assistantUndoMessage(error)
            if assistantUndoSettled(error) { await refreshAfterAssistantUndo() }
        }
    }

    func discardPendingAssistantUndo(_ pending: PendingTodoAssistantUndo) async {
        guard changingAssistantReceiptID == nil,
              let owner = assistantChangesService else { return }
        changingAssistantReceiptID = pending.receiptID
        assistantUndoError = nil
        assistantUndoStatus = nil
        defer { changingAssistantReceiptID = nil }
        do {
            try await owner.discardPendingAssistantUndo(pending)
            pendingAssistantUndos.removeAll { $0.id == pending.id }
            await refreshAfterAssistantUndo()
        } catch {
            assistantUndoError = todoErrorMessage(
                error,
                fallback: "The pending undo could not be removed. Try again."
            )
        }
    }

    private var acknowledgementMismatchMessage: String {
        "The undo acknowledgement did not match this change. Review To-Do before retrying."
    }

    private func removeAssistantChange(receiptID: String, taskID: String, afterRevision: Int) {
        assistantChanges.removeAll {
            $0.receiptId == receiptID && $0.taskId == taskID && $0.afterRevision == afterRevision
        }
    }

    private func invalidateAssistantChangesLoad() {
        assistantChangesGeneration += 1
        loadingAssistantChanges = false
        loadingMoreAssistantChanges = false
    }

    private func refreshAssistantUndoRecovery(
        using owner: any TodoAssistantChangesServing,
        generation: Int? = nil
    ) async {
        do {
            let pending = try await owner.pendingAssistantUndos()
            guard !Task.isCancelled,
                  generation == nil || generation == assistantChangesGeneration else { return }
            pendingAssistantUndos = pending
        } catch {
            guard !Task.isCancelled,
                  generation == nil || generation == assistantChangesGeneration else { return }
            assistantUndoError = "Pending assistant undo recovery could not be checked."
        }
    }

    private func refreshAfterAssistantUndo() async {
        await refreshList()
        await loadAssistantChanges()
    }

    private func assistantUndoSettled(_ error: Error) -> Bool {
        guard case let APIClientError.server(status, envelope) = error else { return false }
        return (status == 404 && envelope.code == "undo_expired")
            || (status == 409 && envelope.code == "undo_conflict")
    }

    private func assistantUndoMessage(_ error: Error) -> String {
        if let error = error as? TodoAssistantChangesError {
            switch error {
            case .earlierUndoNeedsReview:
                return "Review the earlier undo request before starting another for this change."
            case .invalidOwnerResponse:
                return "The owner response did not match this exact change. Review To-Do before retrying."
            case .notUndoable:
                return "This assistant change is no longer undoable. Refresh and review the current to-do."
            case .retryWindowExpired:
                return "This undo has expired. Review the current to-do before making further changes."
            case .uncertain:
                return "The undo could not be confirmed. Review the pending request before retrying the exact change."
            }
        }
        if case let APIClientError.server(_, envelope) = error,
           envelope.code == "undo_expired" {
            return "This undo has expired. Review the current task before making further changes."
        }
        if case let APIClientError.server(_, envelope) = error,
           envelope.code == "undo_conflict" {
            return "This to-do changed after the assistant update. Review its current version before making changes."
        }
        return todoErrorMessage(
            error,
            fallback: "The undo could not be confirmed. Review the pending request before retrying the exact change."
        )
    }
}

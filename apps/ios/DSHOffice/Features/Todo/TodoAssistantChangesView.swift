import SwiftUI

struct TodoAssistantChangesView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: TodoModel
    let workModel: WorkModel?
    @State private var confirmation: AssistantChangeConfirmation?

    var body: some View {
        NavigationStack {
            Group {
                if model.loadingAssistantChanges, model.assistantChanges.isEmpty,
                   model.pendingAssistantUndos.isEmpty {
                    ProgressView("Loading assistant changes…")
                } else if model.assistantChanges.isEmpty, model.pendingAssistantUndos.isEmpty,
                          let message = model.assistantUndoError {
                    ContentUnavailableView(
                        "Undo needs review",
                        systemImage: "exclamationmark.triangle",
                        description: Text(message)
                    )
                } else if model.assistantChanges.isEmpty, model.pendingAssistantUndos.isEmpty,
                          let message = model.assistantUndoStatus {
                    ContentUnavailableView(
                        "Undo confirmed",
                        systemImage: "checkmark.circle",
                        description: Text(
                            [message, model.assistantChangesError].compactMap { $0 }.joined(separator: " ")
                        )
                    )
                } else if model.assistantChanges.isEmpty, model.pendingAssistantUndos.isEmpty,
                          let message = model.assistantChangesError {
                    unavailable(message)
                } else if model.assistantChanges.isEmpty, model.pendingAssistantUndos.isEmpty {
                    ContentUnavailableView(
                        "No recent assistant changes",
                        systemImage: "clock.arrow.circlepath",
                        description: Text("Changes made to To-Do by the assistant will appear here.")
                    )
                } else {
                    changesList
                }
            }
            .navigationTitle("Assistant changes")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .task { await model.loadAssistantChanges() }
        .confirmationDialog(
            confirmation?.title ?? "Confirm change",
            isPresented: Binding(
                get: { confirmation != nil },
                set: { if !$0 { confirmation = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let confirmation {
                confirmationButton(confirmation)
                Button("Cancel", role: .cancel) {}
            }
        } message: {
            if let confirmation { Text(confirmation.message) }
        }
    }

    private var changesList: some View {
        List {
            if !model.pendingAssistantUndos.isEmpty {
                Section("Unconfirmed undo requests") {
                    ForEach(model.pendingAssistantUndos) { pending in
                        pendingRow(pending)
                    }
                }
            }

            Section("Recent") {
                ForEach(model.assistantChanges) { change in
                    changeRow(change)
                }
                if model.assistantChangesNextCursor != nil {
                    Button(model.loadingMoreAssistantChanges ? "Loading…" : "Load more") {
                        Task { await model.loadMoreAssistantChanges() }
                    }
                    .disabled(model.loadingMoreAssistantChanges)
                    .frame(maxWidth: .infinity)
                }
            }

            if let message = model.assistantUndoError ?? model.assistantChangesError {
                Section {
                    Text(message).foregroundStyle(.red)
                    Button("Refresh changes") { Task { await model.loadAssistantChanges() } }
                }
            }
            if let message = model.assistantUndoStatus {
                Section {
                    Label(message, systemImage: "checkmark.circle.fill")
                        .foregroundStyle(OfficeTheme.accent)
                }
            }
        }
        .officeList()
        .refreshable { await model.loadAssistantChanges() }
    }

    private func changeRow(_ change: TodoAssistantChange) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(change.title)
                .font(.body.weight(.semibold))
                .foregroundStyle(OfficeTheme.primaryText)
            Text(assistantChangeDate(change.createdAt))
                .font(.caption)
                .foregroundStyle(OfficeTheme.secondaryText)
            HStack(spacing: 16) {
                conversationLink(change)
                if change.undoable {
                    Button("Undo", role: .destructive) {
                        confirmation = .undo(change)
                    }
                    .disabled(model.changingAssistantReceiptID != nil)
                } else {
                    Text("Undo unavailable")
                        .font(.caption)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
            }
            .frame(minHeight: OfficeTheme.minimumTarget)
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private func conversationLink(_ change: TodoAssistantChange) -> some View {
        if let owner = model.assistantChangesService,
           let workModel {
            NavigationLink("Open conversation") {
                TodoAssistantChangeConversationView(
                    change: change,
                    owner: owner,
                    workModel: workModel
                )
            }
        } else {
            Text("Conversation unavailable")
                .font(.caption)
                .foregroundStyle(OfficeTheme.secondaryText)
        }
    }

    private func pendingRow(_ pending: PendingTodoAssistantUndo) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(
                pending.retryable ? "Undo not confirmed" : "Undo needs review",
                systemImage: "exclamationmark.arrow.triangle.2.circlepath"
            )
            .font(.body.weight(.semibold))
            Text(pending.title)
                .foregroundStyle(OfficeTheme.primaryText)
            Text("Receipt \(pending.receiptID.prefix(8))")
                .font(.caption.monospaced())
                .foregroundStyle(OfficeTheme.secondaryText)
            HStack(spacing: 16) {
                if pending.retryable {
                    Button("Retry exact undo") {
                        confirmation = .retry(pending)
                    }
                    .disabled(model.changingAssistantReceiptID != nil)
                }
                Button("Review To-Do") { dismiss() }
                Menu {
                    Button("I reviewed To-Do", role: .destructive) {
                        confirmation = .discard(pending)
                    }
                } label: {
                    Label("More", systemImage: "ellipsis.circle")
                }
                .disabled(model.changingAssistantReceiptID != nil)
            }
            .frame(minHeight: OfficeTheme.minimumTarget)
        }
        .padding(.vertical, 4)
    }

    private func unavailable(_ message: String) -> some View {
        ContentUnavailableView {
            Label("Assistant changes unavailable", systemImage: "exclamationmark.triangle")
        } description: {
            Text(message)
        } actions: {
            Button("Try again") { Task { await model.loadAssistantChanges() } }
        }
    }

    @ViewBuilder
    private func confirmationButton(_ confirmation: AssistantChangeConfirmation) -> some View {
        switch confirmation {
        case let .undo(change):
            Button("Undo assistant change", role: .destructive) {
                Task { await model.undoAssistantChange(change) }
            }
        case let .retry(pending):
            Button("Retry exact undo") {
                Task { await model.retryAssistantUndo(pending) }
            }
        case let .discard(pending):
            Button("Remove reviewed request", role: .destructive) {
                Task { await model.discardPendingAssistantUndo(pending) }
            }
        }
    }
}

private enum AssistantChangeConfirmation {
    case undo(TodoAssistantChange)
    case retry(PendingTodoAssistantUndo)
    case discard(PendingTodoAssistantUndo)

    var title: String {
        switch self {
        case .undo: "Undo this assistant change?"
        case .retry: "Retry this exact undo?"
        case .discard: "Remove this recovery request?"
        }
    }

    var message: String {
        switch self {
        case let .undo(change):
            "This will undo the assistant change to “\(change.title)”."
        case .retry:
            "The saved request will be retried with the same receipt and identity."
        case let .discard(pending):
            "Confirm you reviewed “\(pending.title)” in To-Do. Removing this does not perform or reverse the undo."
        }
    }
}

private struct TodoAssistantChangeConversationView: View {
    let change: TodoAssistantChange
    let owner: any TodoAssistantChangesServing
    let workModel: WorkModel
    @State private var state = AssistantChangeConversationState.loading

    var body: some View {
        Group {
            switch state {
            case .loading:
                ProgressView("Checking conversation…")
            case let .failed(message, retryable):
                ContentUnavailableView {
                    Label("Conversation unavailable", systemImage: "lock")
                } description: {
                    Text(message)
                } actions: {
                    if retryable { Button("Try again") { Task { await load() } } }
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
        .navigationTitle("Work conversation")
        .task { await load() }
    }

    private func load() async {
        state = .loading
        do {
            let conversation = try await owner.assistantChangeConversation(change)
            try Task.checkCancellation()
            state = .loaded(conversation)
        } catch {
            guard !Task.isCancelled else { return }
            let retryable = !assistantConversationChanged(error)
            state = .failed(
                featureErrorMessage(
                    error,
                    fallback: "This conversation is no longer available from the assistant change."
                ),
                retryable: retryable
            )
        }
    }
}

private enum AssistantChangeConversationState {
    case loading
    case loaded(ConversationSummary)
    case failed(String, retryable: Bool)
}

private func assistantConversationChanged(_ error: Error) -> Bool {
    guard case let APIClientError.server(_, envelope) = error else { return false }
    return ["revision_conflict", "workspace_changed", "source_unavailable"].contains(envelope.code)
}

private func assistantChangeDate(_ value: String) -> String {
    let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
        ?? (try? Date.ISO8601FormatStyle().parse(value))
    return date?.formatted(.relative(presentation: .named)) ?? "Recent"
}

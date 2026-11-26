import SwiftUI

struct TodoConversationLaunchRecoveryView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: TodoModel
    let workModel: WorkModel
    @State private var launchedConversation: ConversationSummary?
    @State private var discardConfirmation: PendingTodoConversationLaunch?

    var body: some View {
        NavigationStack {
            Group {
                if let launchedConversation {
                    conversationView(launchedConversation)
                } else if model.pendingConversationLaunches.isEmpty,
                          let message = model.conversationLaunchRecoveryError {
                    ContentUnavailableView {
                        Label("Recovery unavailable", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(message)
                    } actions: {
                        Button("Try again") { Task { await model.refreshConversationLaunchRecovery() } }
                    }
                } else if model.pendingConversationLaunches.isEmpty,
                          let message = model.conversationLaunchError {
                    ContentUnavailableView(
                        "Conversation start not completed",
                        systemImage: "bubble.left.and.exclamationmark.bubble.right",
                        description: Text(message)
                    )
                } else if model.pendingConversationLaunches.isEmpty {
                    ContentUnavailableView(
                        "No pending conversation starts",
                        systemImage: "checkmark.circle",
                        description: Text("All saved requests have been reviewed.")
                    )
                } else {
                    pendingList
                }
            }
            .navigationTitle(launchedConversation == nil ? "Conversation recovery" : "Work conversation")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .task { await model.refreshConversationLaunchRecovery() }
        .confirmationDialog(
            "Remove this recovery request?",
            isPresented: Binding(
                get: { discardConfirmation != nil },
                set: { if !$0 { discardConfirmation = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let pending = discardConfirmation {
                Button("Remove reviewed request", role: .destructive) {
                    Task { await model.discardPendingConversationLaunch(pending) }
                }
                Button("Cancel", role: .cancel) {}
            }
        } message: {
            Text("Confirm you reviewed Work and To-Do. Removing this does not start or cancel a conversation.")
        }
    }

    private var pendingList: some View {
        List {
            Section("Unconfirmed requests") {
                ForEach(model.pendingConversationLaunches) { pending in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(pending.title).font(.body.weight(.semibold))
                        if let propertyID = pending.propertyID {
                            Text("Property reference \(propertyID)")
                                .font(.caption.monospaced())
                                .foregroundStyle(OfficeTheme.secondaryText)
                        }
                        Text(
                            pending.retryable
                                ? "The exact conversation request can be retried."
                                : "Review Work and To-Do before removing this request."
                        )
                        .font(.caption)
                        .foregroundStyle(OfficeTheme.secondaryText)
                        HStack(spacing: 16) {
                            if pending.retryable {
                                Button("Retry exact request") {
                                    Task { await retry(pending) }
                                }
                            }
                            Button("Review To-Do") { dismiss() }
                            Menu {
                                Button("I reviewed Work and To-Do", role: .destructive) {
                                    discardConfirmation = pending
                                }
                            } label: {
                                Label("More", systemImage: "ellipsis.circle")
                            }
                        }
                        .disabled(model.launchingConversationTaskID != nil)
                        .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .padding(.vertical, 4)
                }
            }
            if let message = model.conversationLaunchError {
                Section {
                    Text(message).foregroundStyle(.red)
                    Button("Refresh requests") { Task { await model.refreshConversationLaunchRecovery() } }
                }
            }
        }
        .officeList()
    }

    private func conversationView(_ conversation: ConversationSummary) -> some View {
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

    private func retry(_ pending: PendingTodoConversationLaunch) async {
        guard let result = await model.retryConversationLaunch(pending) else { return }
        launchedConversation = result.conversation
        await model.refreshList()
    }
}

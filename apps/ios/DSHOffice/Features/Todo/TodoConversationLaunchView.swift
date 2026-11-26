import SwiftUI

struct TodoConversationLaunchView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: TodoModel
    let task: TodoTask
    let workModel: WorkModel
    let finish: () -> Void
    @State private var contextState = TodoConversationContextState.loading
    @State private var selectedPropertyID: String?
    @State private var launchedConversation: ConversationSummary?
    @State private var discardConfirmation: PendingTodoConversationLaunch?

    var body: some View {
        NavigationStack {
            Group {
                if let launchedConversation {
                    launchedConversationView(launchedConversation)
                } else if let pending = model.pendingConversationLaunches.first(where: { $0.taskID == task.id }) {
                    pendingView(pending)
                } else {
                    contextView
                }
            }
            .navigationTitle(launchedConversation == nil ? "Start conversation" : "Work conversation")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(launchedConversation == nil ? "Cancel" : "Done") {
                        dismiss()
                        if launchedConversation != nil { finish() }
                    }
                }
            }
        }
        .task(id: task.revision) { await loadContextIfNeeded() }
        .interactiveDismissDisabled(launchedConversation != nil)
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
                    Task {
                        await model.discardPendingConversationLaunch(pending)
                        await loadContextIfNeeded()
                    }
                }
                Button("Cancel", role: .cancel) {}
            }
        } message: {
            Text("Confirm you reviewed Work and To-Do. Removing this does not start or cancel a conversation.")
        }
    }

    @ViewBuilder
    private var contextView: some View {
        switch contextState {
        case .loading:
            ProgressView("Checking conversation context…")
        case let .failed(message, retryable):
            ContentUnavailableView {
                Label("Conversation unavailable", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                if retryable { Button("Try again") { Task { await loadContext() } } }
            }
        case let .loaded(context):
            Form {
                Section("To-Do") { Text(task.title) }
                propertyOptions(context.properties)
                Section {
                    Button {
                        Task { await launch(propertyID: selectedPropertyID) }
                    } label: {
                        if model.launchingConversationTaskID == task.id {
                            ProgressView().frame(maxWidth: .infinity)
                        } else {
                            Label("Start conversation", systemImage: "bubble.left.and.text.bubble.right")
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .disabled(!canLaunch(context))
                } footer: {
                    Text("Any prepared draft opens editable and is saved securely on this iPhone.")
                }
                if let message = model.conversationLaunchRecoveryError ?? model.conversationLaunchError {
                    Section { Text(message).foregroundStyle(.red) }
                }
            }
        }
    }

    @ViewBuilder
    private func propertyOptions(_ properties: [TodoConversationProperty]) -> some View {
        if properties.isEmpty {
            Section("Property context") {
                Text("No verified property is linked to this to-do.")
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
        } else if let property = properties.first, properties.count == 1 {
            Section("Property context") {
                LabeledContent("Property", value: property.title)
            }
        } else {
            Section {
                Picker("Property", selection: $selectedPropertyID) {
                    Text("Choose a property").tag(nil as String?)
                    ForEach(properties) { property in
                        Text(property.title).tag(Optional(property.id))
                    }
                }
            } header: {
                Text("Property context")
            } footer: {
                Text("Choose the verified property this conversation should use.")
            }
        }
    }

    private func pendingView(_ pending: PendingTodoConversationLaunch) -> some View {
        Form {
            Section {
                Label(
                    pending.retryable ? "Conversation start not confirmed" : "Conversation start needs review",
                    systemImage: "exclamationmark.arrow.triangle.2.circlepath"
                )
                Text(pending.title).font(.headline)
                if let propertyID = pending.propertyID {
                    LabeledContent("Property reference", value: propertyID)
                }
            } footer: {
                Text("This is the exact request saved securely on this iPhone.")
            }
            Section {
                if pending.retryable {
                    Button("Retry exact request") {
                        Task { await retry(pending) }
                    }
                    .disabled(model.launchingConversationTaskID != nil)
                }
                Button("Review To-Do") { dismiss() }
                Button("I reviewed Work and To-Do", role: .destructive) {
                    discardConfirmation = pending
                }
                .disabled(model.launchingConversationTaskID != nil)
            }
            if let message = model.conversationLaunchError {
                Section { Text(message).foregroundStyle(.red) }
            }
        }
    }

    private func launchedConversationView(_ conversation: ConversationSummary) -> some View {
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

    private func loadContextIfNeeded() async {
        guard launchedConversation == nil,
              !model.pendingConversationLaunches.contains(where: { $0.taskID == task.id }) else { return }
        await loadContext()
    }

    private func loadContext() async {
        guard let owner = model.conversationLaunchService else { return }
        contextState = .loading
        do {
            let context = try await owner.conversationContext(for: task)
            try Task.checkCancellation()
            guard context.revision == task.revision else {
                contextState = .failed(
                    "This to-do changed. Close it, refresh To-Do and open it again.",
                    retryable: false
                )
                return
            }
            selectedPropertyID = context.properties.count == 1 ? context.properties[0].id : nil
            contextState = .loaded(context)
        } catch {
            guard !Task.isCancelled else { return }
            contextState = .failed(
                featureErrorMessage(error, fallback: "Conversation context could not be loaded."),
                retryable: conversationContextRetryable(error)
            )
        }
    }

    private func canLaunch(_ context: TodoConversationContext) -> Bool {
        !task.archived
            && model.launchingConversationTaskID == nil
            && model.conversationLaunchRecoveryError == nil
            && (context.properties.count < 2 || selectedPropertyID != nil)
    }

    private func launch(propertyID: String?) async {
        guard let result = await model.launchConversation(for: task, propertyID: propertyID) else { return }
        launchedConversation = result.conversation
        await model.refreshList()
    }

    private func retry(_ pending: PendingTodoConversationLaunch) async {
        guard let result = await model.retryConversationLaunch(pending) else { return }
        launchedConversation = result.conversation
        await model.refreshList()
    }
}

private enum TodoConversationContextState {
    case loading
    case loaded(TodoConversationContext)
    case failed(String, retryable: Bool)
}

private func conversationContextRetryable(_ error: Error) -> Bool {
    guard let error = error as? TodoConversationLaunchError else { return true }
    switch error {
    case .invalidContext, .invalidOwnerResponse: return false
    case .earlierLaunchNeedsReview, .retryWindowExpired, .uncertain: return true
    }
}

import SwiftUI

struct TodoDetailView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: TodoModel
    let task: TodoTask
    let sources: TodoSourceContext
    @State private var title: String
    @State private var notes: String
    @State private var dueDate: Date
    @State private var hasDueDate: Bool
    @State private var priority: TodoPriority
    @State private var status: TodoStatus
    @State private var checklist: [TodoChecklistItem]
    @State private var newStep = ""
    @State private var confirmingDelete = false
    @State private var showingConversationLaunch = false
    @State private var linkedConversations: LinkedConversationListState = .idle

    init(model: TodoModel, task: TodoTask, sources: TodoSourceContext) {
        self.model = model
        self.task = task
        self.sources = sources
        _title = State(initialValue: task.title)
        _notes = State(initialValue: task.notes)
        let parsedDueDate = task.dueDate.flatMap { try? Date($0, strategy: .iso8601.year().month().day()) }
        _dueDate = State(initialValue: parsedDueDate ?? Date())
        _hasDueDate = State(initialValue: task.dueDate != nil)
        _priority = State(initialValue: task.priority)
        _status = State(initialValue: task.status)
        _checklist = State(initialValue: task.checklist)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let pending = model.pendingUpdate, pending.taskID == task.id {
                    Section {
                        Text(pending.retryable ? "The last save was not confirmed." : "The last save needs review.")
                        if pending.retryable {
                            Button("Retry exact save") { Task { if await model.retryUpdate() { dismiss() } } }
                                .disabled(model.saving)
                        }
                        Button("I reviewed the task") { Task { await model.discardPendingUpdate() } }
                    }
                }
                Section {
                    TextField("Title", text: $title)
                    TextField("Notes", text: $notes, axis: .vertical).lineLimit(3 ... 8)
                        .accessibilityIdentifier("todo.detail.notes")
                    Picker("Status", selection: $status) { ForEach(TodoStatus.allCases) { Text($0.label).tag($0) } }
                    Picker("Priority", selection: $priority) {
                        ForEach(TodoPriority.allCases) { Text($0.rawValue.capitalized).tag($0) }
                    }
                    Toggle("Due date", isOn: $hasDueDate)
                    if hasDueDate { DatePicker("Due", selection: $dueDate, displayedComponents: .date) }
                }
                Section("Checklist") {
                    ForEach($checklist) { $item in
                        TodoChecklistItemEditor(item: $item) {
                            checklist.removeAll { $0.id == item.id }
                        }
                    }
                    HStack {
                        TextField("Add a step", text: $newStep)
                        Button("Add") {
                            let value = newStep.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !value.isEmpty, checklist.count < 100 else { return }
                            checklist.append(TodoChecklistItem(
                                id: UUID().uuidString.lowercased(),
                                title: value,
                                done: false
                            ))
                            newStep = ""
                        }
                    }
                }
                if !task.sources.isEmpty { sourceLinks }
                if !task.conversations.isEmpty { conversationLinks }
                if !task.archived { conversationLaunch }
                if !task.archived { moveActions }
                lifecycleActions
                if let message = model.boardChangeError {
                    Section { Text(message).foregroundStyle(.red) }
                }
            }
            .navigationTitle("To-Do")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { if await model.update(task, fields: fields) { dismiss() } } }
                        .disabled(model.saving || model.pendingUpdate != nil || hasPendingBoardChange || title
                            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .confirmationDialog("Permanently delete this to-do?", isPresented: $confirmingDelete) {
                Button("Delete permanently", role: .destructive) {
                    Task { await model.changeLifecycle(task, action: .delete) }
                }
            } message: {
                Text("This removes the archived to-do and its links. You cannot undo it.")
            }
            .sheet(isPresented: $showingConversationLaunch) {
                if let workModel = sources.workModel {
                    TodoConversationLaunchView(
                        model: model,
                        task: task,
                        workModel: workModel,
                        finish: { dismiss() }
                    )
                }
            }
            .task(id: task.revision) { await loadLinkedConversations() }
        }
    }

    @ViewBuilder
    private var conversationLaunch: some View {
        if model.conversationLaunchService != nil, sources.workModel != nil {
            Section {
                Button {
                    showingConversationLaunch = true
                } label: {
                    Label("Start conversation", systemImage: "bubble.left.and.text.bubble.right")
                }
                .disabled(conversationLaunchDisabled)
                .accessibilityIdentifier("todo.startConversation")
            } footer: {
                if hasUnsavedConversationEdits {
                    Text("Save or cancel your edits before starting a conversation.")
                } else if hasPendingBoardChange || model.pendingUpdate != nil {
                    Text("Review the pending to-do change before starting a conversation.")
                } else if model.conversationLaunchRecoveryError != nil {
                    Text("Review conversation recovery from the To-Do list before starting another.")
                }
            }
        }
    }

    @ViewBuilder
    private var conversationLinks: some View {
        Section("Conversations") {
            switch linkedConversations {
            case .idle, .loading:
                ProgressView().accessibilityLabel("Checking linked conversations")
            case let .failed(failure):
                Text(failure.message).foregroundStyle(OfficeTheme.secondaryText)
                if failure.retryable {
                    Button("Try again") { Task { await loadLinkedConversations() } }
                }
            case let .loaded(conversations):
                if let owner = model.service as? any TodoLinkedConversationServing,
                   let workModel = sources.workModel {
                    ForEach(conversations) { conversation in
                        NavigationLink {
                            TodoLinkedConversationView(
                                task: task,
                                conversationID: conversation.id,
                                owner: owner,
                                workModel: workModel
                            )
                        } label: {
                            Text(conversation.title)
                        }
                        .accessibilityIdentifier("todo.conversation.\(conversation.id)")
                    }
                }
                let missing = unavailableConversationCount(conversations)
                if missing > 0 {
                    Text(missing == 1
                        ? "One linked conversation is unavailable."
                        : "\(missing) linked conversations are unavailable.")
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
            }
        }
    }

    private func loadLinkedConversations() async {
        guard !task.conversations.isEmpty else { return }
        guard let owner = model.service as? any TodoLinkedConversationServing,
              sources.workModel != nil else {
            linkedConversations = .loaded([])
            return
        }
        linkedConversations = .loading
        do {
            let loaded = try await owner.linkedConversations(task: task)
            try Task.checkCancellation()
            linkedConversations = .loaded(loaded)
        } catch {
            guard !Task.isCancelled else { return }
            linkedConversations = .failed(todoLinkedConversationFailure(
                error,
                fallback: "Linked conversations could not be checked."
            ))
        }
    }

    private func unavailableConversationCount(_ available: [ConversationSummary]) -> Int {
        let availableIDs = Set(available.map(\.id))
        return Set(task.conversations).subtracting(availableIDs).count
    }

    private var sourceLinks: some View {
        Section("Linked items") {
            ForEach(Array(task.sources.enumerated()), id: \.offset) { index, source in
                if source.type == "marketing" {
                    LabeledContent(source.label, value: "Reagent web")
                } else if sources.supports(source, through: model.service) {
                    NavigationLink {
                        TodoSourceView(task: task, index: index, owner: model.service, context: sources)
                    } label: {
                        Text(source.label)
                    }
                    .accessibilityIdentifier("todo.source.\(index)")
                } else {
                    LabeledContent(source.label, value: "Unavailable here")
                }
            }
        }
    }

    private var lifecycleActions: some View {
        Section {
            if hasPendingBoardChange {
                Text("Review this change in To-Do recovery.")
                    .foregroundStyle(OfficeTheme.secondaryText)
            } else if task.archived {
                Button("Restore") { Task { await model.changeLifecycle(task, action: .restore) } }
                    .disabled(lifecycleDisabled)
                Button("Delete permanently", role: .destructive) { confirmingDelete = true }
                    .disabled(lifecycleDisabled)
            } else {
                Button("Archive") { Task { await model.changeLifecycle(task, action: .archive) } }
                    .disabled(lifecycleDisabled)
            }
        } footer: {
            if fields != originalFields {
                Text("Save or cancel your edits before changing this to-do’s archive state.")
            }
        }
    }

    private var moveActions: some View {
        Section {
            moveButton("Move earlier", direction: .earlier)
            moveButton("Move later", direction: .later)
            Menu("Move to column") {
                ForEach(TodoStatus.allCases.filter { $0 != task.status }) { destination in
                    Button(destination.label) { move(to: .end(destination)) }
                }
            }
            .disabled(lifecycleDisabled || hasPendingBoardChange || !model.canReorder)
        } header: {
            Text("Order")
        } footer: {
            if model.filters.active { Text("Clear filters before reordering to-dos.") }
        }
    }

    private func moveButton(_ title: String, direction: TodoMoveDirection) -> some View {
        let position = model.position(for: task, direction: direction)
        return Button(title) {
            if let current = model.position(for: task, direction: direction) { move(to: current) }
        }
        .disabled(position == nil || lifecycleDisabled || hasPendingBoardChange)
    }

    private func move(to position: TodoBoardPosition) {
        let revision = model.boardRevision
        Task { await model.move(task, to: position, fromBoard: revision) }
    }

    private var hasPendingBoardChange: Bool {
        model.pendingBoardChanges.contains { $0.taskID == task.id }
    }

    private var lifecycleDisabled: Bool {
        model.saving || model.pendingUpdate != nil || fields != originalFields
    }

    private var conversationLaunchDisabled: Bool {
        model.saving
            || model.launchingConversationTaskID != nil
            || model.conversationLaunchRecoveryError != nil
            || model.pendingUpdate != nil
            || hasPendingBoardChange
            || hasUnsavedConversationEdits
    }

    private var hasUnsavedConversationEdits: Bool {
        fields != originalFields
            || !newStep.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var originalFields: TodoEditableFields {
        TodoEditableFields(
            title: task.title, notes: task.notes, dueDate: task.dueDate,
            priority: task.priority, status: task.status, checklist: task.checklist
        )
    }

    private var fields: TodoEditableFields {
        TodoEditableFields(
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            notes: notes,
            dueDate: hasDueDate ? dueDate.formatted(.iso8601.year().month().day()) : nil,
            priority: priority,
            status: status,
            checklist: checklist
        )
    }
}

private struct TodoChecklistItemEditor: View {
    @Binding var item: TodoChecklistItem
    let remove: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("Step", text: $item.title)
                .accessibilityLabel("Step title")
            HStack {
                Toggle("Completed", isOn: $item.done)
                    .accessibilityLabel("Completed, \(stepTitle)")
                Spacer(minLength: 12)
                Button(role: .destructive, action: remove) {
                    Label("Remove step", systemImage: "trash")
                        .labelStyle(.iconOnly)
                        .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Remove \(stepTitle)")
                .accessibilityHint("The step is removed when you save this to-do")
            }
        }
    }

    private var stepTitle: String {
        let value = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? "untitled step" : value
    }
}

private enum LinkedConversationListState {
    case idle
    case loading
    case loaded([ConversationSummary])
    case failed(TodoLinkedConversationFailure)
}

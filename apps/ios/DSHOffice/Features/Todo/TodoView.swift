import SwiftUI
import UniformTypeIdentifiers

struct TodoView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Bindable var model: TodoModel
    let sources: TodoSourceContext
    @State private var showingFilters = false
    @State private var showingRecovery = false
    @State private var showingAssistantChanges = false
    @State private var showingConversationRecovery = false

    var body: some View {
        VStack(spacing: 0) {
            TodoCreateBar(model: model)
            if !model.pendingBoardChanges.isEmpty {
                Button { showingRecovery = true } label: {
                    Label("Review unconfirmed changes", systemImage: "exclamationmark.arrow.triangle.2.circlepath")
                        .frame(minHeight: OfficeTheme.minimumTarget)
                }
            }
            if !model.pendingConversationLaunches.isEmpty || model.conversationLaunchRecoveryError != nil {
                Button { showingConversationRecovery = true } label: {
                    Label(
                        "Review unconfirmed conversation starts",
                        systemImage: "bubble.left.and.exclamationmark.bubble.right"
                    )
                    .frame(minHeight: OfficeTheme.minimumTarget)
                }
            }
            Group {
                if model.loading, model.tasks.isEmpty {
                    ProgressView("Loading To-Do")
                } else if let message = model.errorMessage, model.tasks.isEmpty {
                    ContentUnavailableView(
                        "To-Do unavailable",
                        systemImage: "exclamationmark.triangle",
                        description: Text(message)
                    )
                    .overlay(alignment: .bottom) {
                        Button("Try again") { Task { await model.load() } }.officeProminentAction()
                    }
                } else if model.tasks.isEmpty {
                    ContentUnavailableView(
                        model.filters.active ? "No matching to-dos" : model
                            .archived ? "No archived to-dos" : "No to-dos yet",
                        systemImage: model.archived ? "archivebox" : "checklist"
                    )
                } else if model.preferences.view == .board, !model.archived {
                    TodoBoard(model: model)
                } else {
                    TodoList(model: model)
                }
            }
        }
        .background(OfficeTheme.canvas)
        .navigationTitle("To-Do")
        .navigationBarTitleDisplayMode(dynamicTypeSize.isAccessibilitySize ? .inline : .automatic)
        .searchable(text: $model.filters.query, prompt: "Search to-dos")
        .onSubmit(of: .search) { Task { await model.applyFilters() } }
        .onChange(of: model.filters.query) { old, new in
            if !old.isEmpty, new.isEmpty { Task { await model.applyFilters() } }
        }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if model.assistantChangesService != nil {
                    Button { showingAssistantChanges = true } label: {
                        Label("Recent assistant changes", systemImage: "clock.arrow.circlepath")
                    }
                    .accessibilityIdentifier("todo.assistantChanges")
                }
                Menu {
                    Picker(
                        "View",
                        selection: Binding(
                            get: { model.preferences.view },
                            set: { value in Task { await model.setView(value) } }
                        )
                    ) {
                        Label("List", systemImage: "list.bullet").tag(TodoViewPreference.list)
                        Label("Board", systemImage: "rectangle.split.3x1").tag(TodoViewPreference.board)
                    }
                    Divider()
                    Button { Task { await model.showArchived(!model.archived) } } label: {
                        Label(
                            model.archived ? "Active to-dos" : "Archived to-dos",
                            systemImage: model.archived ? "checklist" : "archivebox"
                        )
                    }
                } label: { Label("View options", systemImage: "ellipsis.circle") }
                Button { showingFilters = true } label: {
                    Label(
                        "Filters",
                        systemImage: model.filters.status != nil || model.filters
                            .priority != nil
                            ? "line.3.horizontal.decrease.circle.fill"
                            : "line.3.horizontal.decrease.circle"
                    )
                }
            }
        }
        .sheet(isPresented: $showingFilters) { TodoFilterView(model: model) }
        .sheet(isPresented: $showingRecovery) { TodoRecoveryView(model: model) }
        .sheet(isPresented: $showingAssistantChanges) {
            TodoAssistantChangesView(model: model, workModel: sources.workModel)
        }
        .sheet(isPresented: $showingConversationRecovery) {
            if let workModel = sources.workModel {
                TodoConversationLaunchRecoveryView(model: model, workModel: workModel)
            }
        }
        .sheet(item: $model.selectedTask) { task in TodoDetailView(model: model, task: task, sources: sources) }
        .task { if model.tasks.isEmpty { await model.load() } }
        .refreshable { await model.refreshList() }
        .safeAreaInset(edge: .bottom) {
            if let message = model.boardChangeError ?? model.errorMessage,
               !model.tasks.isEmpty || model.boardChangeError != nil {
                Text(message).font(.footnote).foregroundStyle(.red).padding(10)
                    .frame(maxWidth: .infinity).background(.regularMaterial)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen.todo")
    }

}

private struct TodoRecoveryView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: TodoModel

    var body: some View {
        NavigationStack {
            List {
                ForEach(model.pendingBoardChanges) { pending in
                    Section {
                        Text(pending.title)
                        if pending.retryable {
                            Button(
                                pending.action == .delete ? "Retry permanent deletion" : "Retry exact change",
                                role: pending.action == .delete ? .destructive : nil
                            ) {
                                Task { await model.retryBoardChange(pending) }
                            }
                            .disabled(model.saving)
                        }
                        Button("I reviewed this change") { Task { await model.discardBoardChange(pending) } }
                            .disabled(model.saving)
                    } header: {
                        Text(pending.action.label)
                    }
                }
                if let message = model.boardChangeError { Text(message).foregroundStyle(.red) }
            }
            .officeList()
            .navigationTitle("To-Do recovery")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .onChange(of: model.pendingBoardChanges.isEmpty) { _, empty in if empty { dismiss() } }
        }
    }
}

private struct TodoList: View {
    @Bindable var model: TodoModel

    var body: some View {
        List {
            ForEach(model.tasks) { task in
                Button { Task { await model.open(task) } } label: { TodoTaskCard(task: task) }
                    .buttonStyle(.plain)
                    .disabled(model.loading || model.saving)
            }
            if model.nextCursor != nil {
                Button(model.loadingMore ? "Loading…" : "Load more") { Task { await model.loadMore() } }
                    .disabled(model.loadingMore).frame(maxWidth: .infinity)
            }
        }
        .officeList()
    }
}

private struct TodoBoard: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Bindable var model: TodoModel
    @State private var selectedStatus = TodoStatus.todo

    var body: some View {
        if horizontalSizeClass == .compact {
            compactBoard
        } else {
            wideBoard
        }
    }

    private var wideBoard: some View {
        ScrollView([.horizontal, .vertical]) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(model.columns, id: \.0) { status, tasks in
                        column(status, tasks: tasks)
                    }
                }
                if model.nextCursor != nil {
                    Button(model.loadingMore ? "Loading…" : "Load more to-dos") {
                        Task { await model.loadMore() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(model.loadingMore || model.loading)
                }
            }
            .padding(OfficeTheme.pageMargin)
        }
    }

    private var compactBoard: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if dynamicTypeSize.isAccessibilitySize {
                    compactStatusMenu
                } else {
                    LazyVGrid(columns: compactStatusColumns, spacing: 8) {
                        ForEach(model.columns, id: \.0) { status, tasks in
                            compactStatusButton(status, count: tasks.count)
                        }
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel("To-Do status")
                }

                let tasks = tasks(for: selectedStatus)
                if tasks.isEmpty {
                    ContentUnavailableView(
                        "No \(selectedStatus.label.lowercased()) to-dos",
                        systemImage: "checklist"
                    )
                    .frame(maxWidth: .infinity, minHeight: 220)
                } else {
                    ForEach(tasks) { task in card(task) }
                }

                if model.nextCursor != nil {
                    Button(model.loadingMore ? "Loading…" : "Load more to-dos") {
                        Task { await model.loadMore() }
                    }
                    .buttonStyle(.bordered)
                    .frame(maxWidth: .infinity)
                    .disabled(model.loadingMore || model.loading)
                }
            }
            .padding(OfficeTheme.pageMargin)
        }
        .onAppear { selectInitialStatus() }
        .onChange(of: model.filters.status) { _, _ in selectInitialStatus() }
    }

    private var compactStatusColumns: [GridItem] {
        Array(repeating: GridItem(.flexible(), spacing: 8), count: 2)
    }

    private var compactStatusMenu: some View {
        Menu {
            ForEach(model.columns, id: \.0) { status, tasks in
                Button { selectedStatus = status } label: {
                    if status == selectedStatus {
                        Label("\(status.label), \(tasks.count)", systemImage: "checkmark")
                    } else {
                        Text("\(status.label), \(tasks.count)")
                    }
                }
                .accessibilityIdentifier("todo.board.status.\(status.rawValue)")
            }
        } label: {
            HStack(spacing: 10) {
                Text(selectedStatus.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(OfficeTheme.primaryText)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Text(tasks(for: selectedStatus).count.formatted())
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(OfficeTheme.secondaryText)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget)
            .background(OfficeTheme.surface, in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius))
            .overlay {
                RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
                    .strokeBorder(OfficeTheme.divider)
                    .allowsHitTesting(false)
            }
        }
        .accessibilityLabel("To-Do status")
        .accessibilityValue("\(selectedStatus.label), \(tasks(for: selectedStatus).count) to-dos")
        .accessibilityHint("Choose a status")
        .accessibilityIdentifier("todo.board.statusPicker")
    }

    private func compactStatusButton(_ status: TodoStatus, count: Int) -> some View {
        Button { selectedStatus = status } label: {
            HStack(spacing: 8) {
                Text(status.label)
                    .font(.subheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Text(count.formatted())
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
            .foregroundStyle(OfficeTheme.primaryText)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget)
            .background(
                selectedStatus == status ? OfficeTheme.accentWash : OfficeTheme.surface,
                in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
            )
            .overlay {
                RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
                    .strokeBorder(selectedStatus == status ? OfficeTheme.accent : OfficeTheme.divider)
                    .allowsHitTesting(false)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(status.label), \(count) to-dos")
        .accessibilityAddTraits(selectedStatus == status ? .isSelected : [])
        .accessibilityIdentifier("todo.board.status.\(status.rawValue)")
    }

    private func tasks(for status: TodoStatus) -> [TodoTask] {
        model.tasks.filter { $0.status == status }
    }

    private func selectInitialStatus() {
        if let filteredStatus = model.filters.status {
            selectedStatus = filteredStatus
        } else if tasks(for: selectedStatus).isEmpty,
                  let firstStatus = model.columns.first(where: { !$0.1.isEmpty })?.0 {
            selectedStatus = firstStatus
        }
    }

    private func column(_ status: TodoStatus, tasks: [TodoTask]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(status.label).font(.headline)
                Spacer()
                Text("\(tasks.count)").foregroundStyle(OfficeTheme.secondaryText)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .dropDestination(for: TodoBoardDrag.self, isEnabled: model.canReorder) { items, _ in
                drop(items, at: .end(status))
            }
            ForEach(tasks) { task in draggableCard(task) }
        }
        .frame(width: 280, alignment: .topLeading)
        .padding(12)
        .background(OfficeTheme.divider.opacity(0.22), in: RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func draggableCard(_ task: TodoTask) -> some View {
        if model.canReorder {
            card(task)
                .draggable(TodoBoardDrag(
                    taskID: task.id, taskRevision: task.revision, boardRevision: model.boardRevision,
                    scope: model.dragScope
                ))
                .dropDestination(for: TodoBoardDrag.self) { items, _ in
                    drop(items, at: .before(task.id))
                }
        } else {
            card(task)
        }
    }

    private func card(_ task: TodoTask) -> some View {
        Button { Task { await model.open(task) } } label: { TodoTaskCard(task: task) }
            .disabled(model.loading || model.saving)
            .buttonStyle(.plain)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(OfficeTheme.surface, in: RoundedRectangle(cornerRadius: 8))
    }

    private func drop(_ items: [TodoBoardDrag], at position: TodoBoardPosition) {
        guard items.count == 1, let drag = items.first, drag.scope == model.dragScope,
              let task = model.tasks.first(where: { $0.id == drag.taskID && $0.revision == drag.taskRevision }) else {
            return
        }
        Task { await model.move(task, to: position, fromBoard: drag.boardRevision) }
    }
}

private struct TodoBoardDrag: Codable, Transferable {
    let taskID: String
    let taskRevision: Int
    let boardRevision: Int
    let scope: UUID

    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: .json).visibility(.ownProcess)
    }
}

private struct TodoTaskCard: View {
    let task: TodoTask

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(task.title).foregroundStyle(OfficeTheme.primaryText).multilineTextAlignment(.leading)
                if !metadata.isEmpty {
                    Text(metadata.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(OfficeTheme.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer()
            Image(systemName: "chevron.right")
                .font(.caption)
                .foregroundStyle(OfficeTheme.secondaryText)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
        .padding(.vertical, 8)
    }

    private var metadata: [String] {
        var values: [String] = []
        if task.status != .todo { values.append(task.status.label) }
        if let due = task.dueDate { values.append(due) }
        if task.priority == .high { values.append("High priority") }
        if !task.checklist.isEmpty {
            values.append("\(task.checklist.filter(\.done).count)/\(task.checklist.count) steps")
        }
        return values
    }
}

private struct TodoFilterView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: TodoModel

    var body: some View {
        NavigationStack {
            Form {
                Picker("Status", selection: $model.filters.status) {
                    Text("All statuses").tag(TodoStatus?.none)
                    ForEach(TodoStatus.allCases) { status in Text(status.label).tag(Optional(status)) }
                }
                Picker("Priority", selection: $model.filters.priority) {
                    Text("All priorities").tag(TodoPriority?.none)
                    ForEach(TodoPriority.allCases) { priority in
                        Text(priority.rawValue.capitalized).tag(Optional(priority))
                    }
                }
            }
            .navigationTitle("Filters")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Clear") { model.filters.status = nil; model.filters.priority = nil }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss(); Task { await model.applyFilters() } }
                }
            }
        }
    }
}

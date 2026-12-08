import SwiftUI

struct WorkView: View {
    @Bindable var model: WorkModel
    let filesModel: FilesModel?
    @State private var conversationConfirmation: ConversationConfirmation?
    @State private var renameEditor: RenameEditorInput?
    @State private var createdConversation: ConversationSummary?
    @State private var showingNewChat = false

    init(model: WorkModel, filesModel: FilesModel? = nil) {
        self.model = model
        self.filesModel = filesModel
    }

    var body: some View {
        Group {
            if model.showsInitialEmptyState {
                ContentUnavailableView {
                    Label("Start a chat", systemImage: "bubble.left.and.bubble.right")
                } description: {
                    Text("Your conversations will appear here.")
                } actions: {
                    if model.supportsConversationCreation {
                        newConversationButton.officeProminentAction()
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ChatAppearance.canvas)
            } else {
                List {
                    pendingCreation
                    pendingPropertyConversations
                    pendingDeletions
                    pendingRenames
                    Section {
                        if model.showsSearchProgress {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Searching conversations…")
                                    .foregroundStyle(OfficeTheme.secondaryText)
                            }
                            .frame(minHeight: OfficeTheme.minimumTarget)
                            .accessibilityElement(children: .combine)
                        } else if model.showsEmptySearchState {
                            ContentUnavailableView.search(text: model.searchText)
                                .accessibilityIdentifier("work.search.empty")
                                .listRowBackground(Color.clear)
                        }
                        ForEach(model.displayedConversations) { conversation in
                            NavigationLink {
                                conversationHistory(conversation)
                            } label: {
                                ConversationRow(conversation: conversation)
                            }
                            .listRowBackground(ChatAppearance.canvas)
                            .listRowSeparatorTint(ChatAppearance.divider)
                            .disabled(model.isCreatingConversation)
                            .swipeActions(allowsFullSwipe: false) {
                                if model.canRenameConversation(conversation.id) {
                                    Button {
                                        let proposal = model.proposedRenameTitle(for: conversation.id)
                                        renameEditor = RenameEditorInput(
                                            conversation: conversation, proposedTitle: proposal
                                        )
                                    } label: {
                                        Label("Rename", systemImage: "pencil")
                                    }
                                    .tint(OfficeTheme.accent)
                                    .disabled(model.isLoading || model.isMutatingConversation)
                                }
                                if model.canForkConversation(conversation) {
                                    Button {
                                        conversationConfirmation = .fork(conversation)
                                    } label: {
                                        Label("Fork", systemImage: "square.on.square")
                                    }
                                    .tint(OfficeTheme.accent)
                                    .disabled(model.isLoading || model.isMutatingConversation)
                                }
                                if model.canDeleteConversation(conversation.id) {
                                    Button {
                                        conversationConfirmation = .delete(conversation)
                                    } label: {
                                        Label("Delete", systemImage: "trash")
                                    }
                                    .tint(.red)
                                    .disabled(model.isLoading || model.isMutatingConversation)
                                }
                            }
                        }
                    }
                    if let failure = model.failure {
                        Section {
                            Label(failure, systemImage: "exclamationmark.circle")
                                .foregroundStyle(OfficeTheme.primaryText)
                            Button("Try again") {
                                Task { await model.retryConversationLoad() }
                            }
                        }
                    }
                    if model.canLoadMore {
                        Button("Load more") { Task { await model.loadMore() } }
                            .disabled(model.isLoading || model.isMutatingConversation)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .background(ChatAppearance.canvas)
            }
        }
        .overlay {
            if model.deletingConversationID != nil {
                ProgressView("Deleting conversation…").padding().background(.regularMaterial, in: Capsule())
            } else if model.renamingConversationID != nil {
                ProgressView("Saving title…").padding().background(.regularMaterial, in: Capsule())
            } else if model.isCreatingConversation, !model.isOpeningNewChat {
                ProgressView("Creating conversation…").padding().background(.regularMaterial, in: Capsule())
            } else if model.isLoading, model.conversations.isEmpty, !model.showsSearchProgress {
                ProgressView().accessibilityLabel("Loading conversations")
            }
        }
        .alert(
            conversationConfirmation?.title ?? "Confirm conversation action",
            isPresented: conversationConfirmationPresented, presenting: conversationConfirmation
        ) { action in
            switch action {
            case let .delete(conversation):
                Button("Delete conversation", role: .destructive) {
                    Task { await model.deleteConversation(conversation) }
                }
            case let .fork(source):
                Button("Fork conversation") {
                    Task { createdConversation = await model.forkConversation(source) }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { action in
            Text(action.message)
        }
        .alert("Conversation deletion", isPresented: deletionFailure, presenting: model.deletionIssue) { issue in
            switch issue {
            case let .retry(deletion, _):
                Button("Retry deletion", role: .destructive) { Task { await model.retryDeletion(deletion) } }
            case .refresh:
                Button("Refresh conversations") { Task { await model.load() } }
            case .notice:
                EmptyView()
            }
            Button("Close", role: .cancel) {}
        } message: { issue in
            Text(issue.message)
        }
        .sheet(item: $renameEditor) { input in
            ConversationRenameEditor(input: input) { title in
                renameEditor = nil
                Task { await model.renameConversation(input.conversation, title: title) }
            }
        }
        .alert("Conversation title", isPresented: renameFailure, presenting: model.renameIssue) { issue in
            renameIssueActions(issue)
            Button("Close", role: .cancel) {}
        } message: { issue in
            Text(issue.message)
        }
        .alert("Conversation request", isPresented: creationFailure, presenting: model.creationIssue) { issue in
            switch issue {
            case let .retry(creation, _):
                Button("Retry conversation request") {
                    Task { createdConversation = await model.retryCreation(creation) }
                }
            case let .refreshFork(source, _):
                Button("Refresh source") {
                    Task {
                        if let current = await model.refreshConversationForFork(source) {
                            conversationConfirmation = .fork(current)
                        }
                    }
                }
            case .notice:
                EmptyView()
            }
            Button("Close", role: .cancel) {}
        } message: { issue in
            Text(issue.message)
        }
        .navigationDestination(item: $createdConversation) { conversationHistory($0) }
        .navigationDestination(isPresented: $showingNewChat) { NewChatDraftView(model: model) }
        .navigationTitle(PrimaryDestination.work.title)
        .navigationBarTitleDisplayMode(.inline)
        .searchable(
            text: $model.searchText,
            placement: .navigationBarDrawer(displayMode: .automatic),
            prompt: "Search conversation titles"
        )
        .accessibilityIdentifier("screen.work")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                LiveVoiceButton()
                if model.supportsConversationCreation, !model.showsInitialEmptyState {
                    newConversationButton
                }
                if let filesModel {
                    Menu {
                        NavigationLink {
                            FilesView(model: filesModel)
                        } label: {
                            Label("Files", systemImage: "folder")
                        }
                        .accessibilityIdentifier("work.files")
                        .disabled(model.isCreatingConversation)
                    } label: {
                        Label("More", systemImage: "ellipsis")
                    }
                    .accessibilityIdentifier("work.more")
                }
            }
        }
        .task(id: model.searchText) {
            if model.shouldDebounceSearch {
                do { try await Task.sleep(for: .milliseconds(250)) }
                catch { return }
                await model.search()
            } else {
                await model.load()
            }
        }
        .task { await (model.repository as? any ConversationWorkspacePrewarming)?.prewarmWorkspace() }
        .refreshable { await model.load() }
    }
}

private extension WorkView {
    private func conversationHistory(_ conversation: ConversationSummary) -> some View {
        ConversationHistoryView(
            model: ConversationHistoryModel(conversation: conversation, repository: model.repository),
            composeModel: model.composeModel(for: conversation.id, sourceRevision: conversation.revision),
            resultRepository: model.resultRepository
        )
    }

    private var newConversationButton: some View {
        Button { showingNewChat = true } label: {
            Label(model.pendingCreation == nil ? "New chat" : "Resume new chat", systemImage: "square.and.pencil")
        }
        .disabled(model.isMutatingConversation || model.isOpeningNewChat)
        .accessibilityIdentifier("work.newConversation")
    }

    @ViewBuilder
    private var pendingCreation: some View {
        if !model.pendingForks.isEmpty {
            Section("Pending forks") {
                ForEach(model.pendingForks) { fork in
                    if let source = fork.source {
                        Button {
                            model.offerCreationRetry(fork)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(source.title).foregroundStyle(OfficeTheme.primaryText)
                                Text("Review fork request").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                            }
                            .frame(minHeight: OfficeTheme.minimumTarget)
                        }
                        .disabled(model.isLoading || model.isMutatingConversation)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var pendingPropertyConversations: some View {
        if !model.pendingPropertyConversations.isEmpty {
            Section {
                ForEach(model.pendingPropertyConversations) { creation in
                    Button {
                        model.offerCreationRetry(creation)
                    } label: {
                        Label("Recover property conversation", systemImage: "arrow.clockwise")
                            .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .disabled(model.isLoading || model.isMutatingConversation)
                    .accessibilityIdentifier("work.propertyConversation.recover.\(creation.id)")
                }
            } header: {
                Text("Pending property conversations")
            } footer: {
                Text("If you already saved the room scan, you can recover a copy from Files.")
            }
        }
    }

    @ViewBuilder
    private var pendingDeletions: some View {
        if !model.pendingDeletions.isEmpty || model.deletionRecoveryFailure != nil {
            Section("Pending deletions") {
                ForEach(model.pendingDeletions) { deletion in
                    Button {
                        model.offerDeletionRetry(deletion)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(deletion.title).foregroundStyle(OfficeTheme.primaryText)
                            Text("Review deletion").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                        }
                        .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .disabled(model.isLoading || model.isMutatingConversation)
                }
                if let failure = model.deletionRecoveryFailure {
                    Text(failure).foregroundStyle(OfficeTheme.secondaryText)
                    Button("Refresh Work") { Task { await model.load() } }
                }
            }
        }
    }

    @ViewBuilder
    private var pendingRenames: some View {
        if !model.pendingRenames.isEmpty || model.renameRecoveryFailure != nil {
            Section("Pending title changes") {
                ForEach(model.pendingRenames) { rename in
                    Button {
                        model.offerRenameRetry(rename)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(rename.title).foregroundStyle(OfficeTheme.primaryText)
                            Text("Review title change").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                        }
                        .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .disabled(model.isLoading || model.isMutatingConversation)
                }
                if let failure = model.renameRecoveryFailure {
                    Text(failure).foregroundStyle(OfficeTheme.secondaryText)
                    Button("Refresh Work") { Task { await model.load() } }
                }
            }
        }
    }

    @ViewBuilder
    private func renameIssueActions(_ issue: ConversationRenameIssue) -> some View {
        switch issue {
        case let .retry(rename, _):
            Button("Retry title change") { Task { await model.retryRename(rename) } }
        case let .refresh(rename, _):
            Button("Refresh conversations") {
                Task {
                    if let current = await model.refreshConversationForRename(rename) {
                        renameEditor = RenameEditorInput(conversation: current, proposedTitle: rename.title)
                    }
                }
            }
        case let .draft(conversation, title, _):
            Button("Edit title") { renameEditor = RenameEditorInput(conversation: conversation, proposedTitle: title) }
        case .notice:
            EmptyView()
        }
    }

    private var conversationConfirmationPresented: Binding<Bool> {
        Binding(get: { conversationConfirmation != nil }, set: { if !$0 { conversationConfirmation = nil } })
    }

    private var deletionFailure: Binding<Bool> {
        Binding(get: { model.deletionIssue != nil }, set: { if !$0 { model.deletionIssue = nil } })
    }

    private var renameFailure: Binding<Bool> {
        Binding(get: { model.renameIssue != nil }, set: { if !$0 { model.renameIssue = nil } })
    }

    private var creationFailure: Binding<Bool> {
        Binding(
            get: { model.creationIssue != nil && !model.isNewChatCreationIssue },
            set: { if !$0, !model.isNewChatCreationIssue { model.creationIssue = nil } }
        )
    }
}

private enum ConversationConfirmation {
    case delete(ConversationSummary)
    case fork(ConversationSummary)

    var title: String {
        switch self {
        case .delete: "Delete conversation?"
        case .fork: "Fork conversation?"
        }
    }

    var message: String {
        switch self {
        case let .delete(conversation):
            "“\(conversation.title)” and its draft will be permanently removed from your workspace."
        case let .fork(source):
            "Copy “\(source.title)” through its latest completed turn. The original will remain in Chat."
        }
    }
}

private struct RenameEditorInput: Identifiable {
    let conversation: ConversationSummary
    var proposedTitle: String?
    var id: String { conversation.id }
}

private struct ConversationRenameEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    let input: RenameEditorInput
    let save: (String) -> Void

    init(input: RenameEditorInput, save: @escaping (String) -> Void) {
        self.input = input
        self.save = save
        _title = State(initialValue: input.proposedTitle ?? input.conversation.title)
    }

    var body: some View {
        NavigationStack {
            Form {
                if input.proposedTitle != nil {
                    LabeledContent("Current title", value: input.conversation.title)
                }
                TextField("Conversation title", text: $title, axis: .vertical)
                    .lineLimit(1...3)
                    .accessibilityIdentifier("work.rename.title")
            }
            .navigationTitle("Rename conversation")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save(title) }
                        .disabled(title == input.conversation.title || !ConversationRenameJournal.isValidTitle(title))
                }
            }
        }
    }
}

private struct ConversationRow: View {
    let conversation: ConversationSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(conversation.displayTitle)
                .font(.body.weight(.semibold))
                .foregroundStyle(OfficeTheme.primaryText)
                .lineLimit(2)
            Text(createdAt.formatted(date: .abbreviated, time: .shortened))
                .font(.footnote)
                .foregroundStyle(OfficeTheme.secondaryText)
        }
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var createdAt: Date { Date(timeIntervalSince1970: conversation.createdAt / 1000) }
}

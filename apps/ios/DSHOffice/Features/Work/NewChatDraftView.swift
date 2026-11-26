import SwiftUI

protocol NewChatDraftStoring: Sendable {
    func restoreNewChatDraft() async throws -> String?
    func saveNewChatDraft(_ text: String) async throws
    func attachNewChatDraft(_ text: String, to conversation: ConversationSummary) async throws
}

@MainActor
@Observable
final class NewChatDraft {
    private let storage: (any NewChatDraftStoring)?
    private var hasRestored = false
    private var isRestoring = false
    private var hasChanges = false
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    private(set) var text = ""
    private(set) var isTransferring = false
    private(set) var isOpening = false
    private(set) var storageIssue: String?

    init(storage: (any NewChatDraftStoring)?) {
        self.storage = storage
    }

    func beginOpening() -> Bool {
        guard !isOpening else { return false }
        isOpening = true
        return true
    }

    func finishOpening() { isOpening = false }

    func restore() async {
        guard !hasRestored, !isRestoring else { return }
        isRestoring = true
        defer { isRestoring = false }
        do {
            let restored = try await storage?.restoreNewChatDraft()
            if !hasChanges { text = restored ?? "" }
            hasRestored = true
            if hasChanges { scheduleSave() }
        } catch {
            storageIssue = "Your saved draft could not be restored."
        }
    }

    func update(_ value: String) {
        guard !isTransferring, value != text else { return }
        text = value
        hasChanges = true
        if hasRestored { scheduleSave() }
    }

    func flush() async {
        guard !isTransferring, hasRestored, hasChanges else { return }
        scheduleSave(delay: .zero)
        await saveTask?.value
    }

    func transfer(to conversation: ConversationSummary) async throws -> String? {
        isTransferring = true
        defer { isTransferring = false }
        saveTask?.cancel()
        await saveTask?.value
        let message = text
        // A failed restore must not replace or remove a draft that we were unable to read.
        guard hasRestored else { throw ConversationComposeError.invalidReceipt }
        if let storage {
            if hasChanges { try await storage.saveNewChatDraft(message) }
            try await storage.attachNewChatDraft(message, to: conversation)
        }
        text = ""
        hasChanges = false
        storageIssue = nil
        return message.isEmpty ? nil : message
    }

    private func scheduleSave(delay: Duration = .milliseconds(350)) {
        let previous = saveTask
        previous?.cancel()
        let value = text
        saveTask = Task { [weak self] in
            await previous?.value
            do { try await Task.sleep(for: delay) }
            catch { return }
            guard let self, !isTransferring, !Task.isCancelled else { return }
            await save(value)
        }
    }

    private func save(_ value: String) async {
        do {
            try await storage?.saveNewChatDraft(value)
            if text == value {
                hasChanges = false
                storageIssue = nil
            }
        } catch {
            if text == value { storageIssue = "Your draft could not be saved on this iPhone." }
        }
    }
}

struct NewChatDraftView: View {
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var inputFocused: Bool
    @State private var didStart = false
    @State private var failedToOpen = false
    @State private var conversation: ConversationSummary?
    @State private var focusConfirmedComposer = false
    let model: WorkModel

    var body: some View {
        Group {
            if let conversation {
                ConversationHistoryView(
                    model: ConversationHistoryModel(conversation: conversation, repository: model.repository),
                    composeModel: model.composeModel(for: conversation.id, sourceRevision: conversation.revision),
                    resultRepository: model.resultRepository,
                    focusComposerOnOpen: focusConfirmedComposer
                )
            } else {
                openingChat
            }
        }
        .task(id: model.isLoading) {
            guard !didStart, !model.isLoading else { return }
            didStart = true
            Task { await openNewChat(allowRetry: false) }
        }
    }

    private var openingChat: some View {
        Color.clear
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .safeAreaInset(edge: .bottom, spacing: 0) { draftComposer }
            .background(OfficeTheme.canvas)
            .navigationTitle("New chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { LiveVoiceButton() }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { Task { await model.newChatDraft.flush() } }
            }
            .onDisappear { Task { await model.newChatDraft.flush() } }
    }

    private var draftComposer: some View {
        VStack(alignment: .leading, spacing: 8) {
            openingStatus
            ChatComposerSurface(isFocused: inputFocused) {
                ChatMessageField(text: Binding(
                    get: { model.newChatDraft.text }, set: { model.newChatDraft.update($0) }
                ))
                .focused($inputFocused)
                .disabled(model.newChatDraft.isTransferring)
                ChatComposerAction("Send message", icon: "arrow.up") {}
                    .disabled(true)
            }
            if let issue = model.newChatDraft.storageIssue {
                Text(issue).font(.footnote).foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .frame(maxWidth: 580, alignment: .leading)
        .padding(.horizontal, OfficeTheme.pageMargin)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .background(OfficeTheme.canvas)
    }

    @ViewBuilder
    private var openingStatus: some View {
        if model.isLoading || model.isOpeningNewChat {
            ProgressView("Starting chat…")
                .font(.footnote)
                .foregroundStyle(OfficeTheme.secondaryText)
        } else if failedToOpen {
            let notice = model.newChatDraft.text.isEmpty
                ? "Couldn’t start the chat." : "Couldn’t start the chat. Your draft is still here."
            Text(notice)
                .font(.footnote)
                .foregroundStyle(OfficeTheme.primaryText)
            Button("Try again") { Task { await openNewChat(allowRetry: true) } }
                .font(.subheadline.weight(.semibold))
                .frame(minHeight: OfficeTheme.minimumTarget)
                .accessibilityIdentifier("work.newChat.retry")
        }
    }

    private func openNewChat(allowRetry: Bool) async {
        failedToOpen = false
        if let opened = await model.openNewChat(allowRetry: allowRetry) {
            focusConfirmedComposer = inputFocused
            conversation = opened
        } else {
            failedToOpen = true
        }
    }
}

extension WorkModel {
    func openNewChat(allowRetry: Bool) async -> ConversationSummary? {
        guard supportsConversationCreation, !isLoading, !isMutatingConversation,
              newChatDraft.beginOpening() else { return nil }
        defer { newChatDraft.finishOpening() }
        await newChatDraft.restore()
        if creationRecoveryFailure != nil {
            guard allowRetry else { return nil }
            await discoverCreation()
        }
        if let pending = pendingCreation {
            guard allowRetry else { return nil }
            return await performCreation(transferDraft: true) { try await $0.verify(pending) }
        }
        guard canCreateConversation else { return nil }
        return await performCreation(transferDraft: true) { try await $0.begin() }
    }

    func transferNewChatDraft(
        to conversation: ConversationSummary, creation: PendingConversationCreation
    ) async -> Bool {
        do {
            if let text = try await newChatDraft.transfer(to: conversation),
               let composer = composeModel(for: conversation.id, sourceRevision: conversation.revision),
               composer.draft.isEmpty {
                composer.draft = text
            }
            return true
        } catch {
            creationIssue = .retry(creation, "The draft could not be moved into this chat. Try again.")
            return false
        }
    }
}

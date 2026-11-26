import SwiftUI

struct ConversationQueueSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: ConversationQueueModel
    @State private var editing: QueueEditDraft?
    @State private var removing: ConversationQueueItem?

    var body: some View {
        NavigationStack {
            Group {
                if model.isAccessUnavailable {
                    ContentUnavailableView(
                        "Conversation unavailable", systemImage: "lock",
                        description: Text(model.failure ?? "Close this queue and reopen the conversation.")
                    )
                } else if model.hasLoaded, !model.available {
                    ContentUnavailableView(
                        "Pending queue unavailable", systemImage: "text.line.last.and.arrowtriangle.forward",
                        description: Text("This conversation does not currently expose a pending message queue.")
                    )
                } else if model.hasLoaded, model.items.isEmpty, model.failure == nil {
                    ContentUnavailableView(
                        "No pending messages", systemImage: "tray",
                        description: Text("Messages waiting behind the current response will appear here.")
                    )
                } else {
                    queueList
                }
            }
            .overlay {
                if model.isLoading, model.items.isEmpty {
                    ProgressView("Loading pending messages")
                }
            }
            .navigationTitle("Pending messages")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { model.close(); dismiss() }
                }
            }
        }
        .task { if !model.hasLoaded { await model.load() } }
        .sheet(item: $editing) { draft in
            QueueEditSheet(draft: draft) { item, text in
                await model.edit(item, text: text)
            }
        }
        .confirmationDialog(
            "Remove this pending message?", isPresented: Binding(
                get: { removing != nil }, set: { if !$0 { removing = nil } }
            ), titleVisibility: .visible, presenting: removing
        ) { item in
            Button("Remove message", role: .destructive) {
                removing = nil
                Task { await model.remove(item) }
            }
            Button("Keep message", role: .cancel) { removing = nil }
        } message: { _ in
            Text("The message will not be sent. This cannot be undone.")
        }
        .onDisappear { model.close() }
    }

    private var queueList: some View {
        List {
            if let notice = model.actionNotice {
                Section { Label(notice, systemImage: "arrow.clockwise.circle") }
            }
            ForEach(model.items) { item in
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label(item.placement == .steering ? "Steering" : "Waiting", systemImage:
                                item.placement == .steering ? "arrow.triangle.branch" : "clock")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(OfficeTheme.secondaryText)
                            Spacer()
                            if item.hasAttachments {
                                Label("Attachments", systemImage: "paperclip")
                                    .font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                            }
                        }
                        Text(item.text).foregroundStyle(OfficeTheme.primaryText).textSelection(.enabled)
                        HStack {
                            Button("Edit") { editing = QueueEditDraft(item: item) }
                                .disabled(!item.canEdit || model.mutatingItemID != nil)
                            if item.canSteer {
                                Button("Steer next") { Task { await model.steer(item) } }
                                    .disabled(model.mutatingItemID != nil)
                                    .accessibilityHint(
                                        "Send at the next step. If the response is stopping, this can start a new turn."
                                    )
                            }
                            Spacer()
                            Button("Remove", role: .destructive) { removing = item }
                                .disabled(model.mutatingItemID != nil)
                        }
                        .buttonStyle(.borderless)
                        if item.canSteer {
                            Text(
                                "Steer sends this at the next step. "
                                    + "If the response is stopping, it can start a new turn."
                            )
                                .font(.caption)
                                .foregroundStyle(OfficeTheme.secondaryText)
                        }
                        if model.mutatingItemID == item.id {
                            ProgressView().accessibilityLabel("Updating pending message")
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            if model.nextCursor != nil {
                Button(model.isLoadingMore ? "Loading…" : "Load more") {
                    Task { await model.load(reset: false) }
                }
                .disabled(model.isLoadingMore || model.mutatingItemID != nil)
                .frame(maxWidth: .infinity)
            }
            if let failure = model.failure, !model.isAccessUnavailable {
                Section {
                    Label(failure, systemImage: "exclamationmark.circle")
                    Button("Refresh queue") { Task { await model.load() } }
                }
            }
        }
        .officeList()
        .refreshable { await model.load() }
    }
}

private struct QueueEditDraft: Identifiable {
    let item: ConversationQueueItem
    var text: String
    var id: String { item.id }

    init(item: ConversationQueueItem) {
        self.item = item
        text = item.text
    }
}

private struct QueueEditSheet: View {
    @Environment(\.dismiss) private var dismiss
    let item: ConversationQueueItem
    let save: @MainActor (ConversationQueueItem, String) async -> String?
    @State private var text: String
    @State private var isSaving = false
    @State private var failure: String?

    init(
        draft: QueueEditDraft,
        save: @escaping @MainActor (ConversationQueueItem, String) async -> String?
    ) {
        item = draft.item
        self.save = save
        _text = State(initialValue: draft.text)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 8) {
                TextEditor(text: $text)
                    .frame(minHeight: 180)
                    .disabled(isSaving)
                    .accessibilityLabel("Pending message")
                Text("\(text.utf16.count) / 32,000")
                    .font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                if let failure {
                    Label(failure, systemImage: "exclamationmark.circle")
                        .font(.footnote).foregroundStyle(OfficeTheme.primaryText)
                    Text("Your text is unchanged. Copy it, or cancel and reopen the latest queue item.")
                        .font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                }
            }
            .padding(OfficeTheme.pageMargin)
            .navigationTitle("Edit pending message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        isSaving = true
                        failure = nil
                        Task {
                            let message = await save(item, text)
                            isSaving = false
                            if let message { failure = message } else { dismiss() }
                        }
                    }
                        .disabled(
                            isSaving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                || text.utf16.count > 32_000
                        )
                }
            }
        }
        .interactiveDismissDisabled(isSaving)
    }
}

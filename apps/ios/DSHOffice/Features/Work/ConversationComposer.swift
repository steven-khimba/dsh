import SwiftUI

struct ConversationComposer: View {
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var inputFocused: Bool
    @State private var showsPrivacy = false
    @State private var didApplyInitialFocus = false
    @Bindable var model: ConversationComposeModel
    let steeringAvailable: Bool
    let isStopping: Bool
    let stopResponse: (() -> Void)?
    var focusOnOpen = false
    let refreshHistory: @MainActor () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            controls
            if let error = model.errorMessage {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(OfficeTheme.primaryText)
            }
        }
        .frame(maxWidth: 580, alignment: .leading)
        .padding(.horizontal, OfficeTheme.pageMargin)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .background(OfficeTheme.canvas)
        .sheet(isPresented: $showsPrivacy) {
            if let preference = model.preference, let disclosure = preference.disclosure {
                privacySheet(disclosure, consented: preference.consented)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { Task { await model.persistDraftNow() } }
        }
        .onChange(of: canEdit, initial: true) { _, canEdit in
            if focusOnOpen, canEdit, !didApplyInitialFocus {
                didApplyInitialFocus = true
                inputFocused = true
            }
        }
    }

    @ViewBuilder
    private var controls: some View {
        if let preference = model.preference, preference.disclosure != nil {
            if preference.consented {
                if let pending = model.pendingMessage {
                    ScrollView { pendingMessageView(pending) }
                        .frame(maxHeight: 160)
                }
                editor
                if let issue = model.draftStatusMessage {
                    Label(issue, systemImage: "exclamationmark.circle")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
                if model.draft.utf16.count >= 30000 {
                    secondaryText("\(model.draft.utf16.count.formatted()) / 32,000")
                }
            } else {
                Button {
                    showsPrivacy = true
                } label: {
                    Label("Review AI privacy to start", systemImage: "hand.raised")
                        .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget, alignment: .leading)
                }
                .buttonStyle(.plain)
                .foregroundStyle(OfficeTheme.accent)
            }
        } else if model.isLoading {
            ProgressView("Checking AI privacy preference…")
                .frame(minHeight: OfficeTheme.minimumTarget)
        } else {
            secondaryText("AI messaging is currently unavailable.")
            Button("Try again") { Task { await model.load() } }
                .frame(minHeight: OfficeTheme.minimumTarget)
        }
    }

    private var editor: some View {
        ChatComposerSurface(isFocused: inputFocused) {
            options
            ChatMessageField(text: $model.draft)
                .focused($inputFocused)
                .disabled(!canEdit)
                .onChange(of: model.draft) { _, _ in model.draftChanged() }
            if isStopping {
                ProgressView().frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                    .accessibilityLabel("Stopping response")
            } else if let stopResponse {
                ChatComposerAction(
                    "Stop response", icon: "stop.fill", prominent: !hasDraft, action: stopResponse
                )
                    .accessibilityIdentifier("work.conversation.stop")
            }
            if (stopResponse == nil && !isStopping) || hasDraft {
                ChatComposerAction("Send message", icon: "arrow.up") { send(.queue) }
                    .disabled(!model.canSend)
                    .accessibilityIdentifier("work.composer.send")
            }
        }
    }

    private var hasDraft: Bool { !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private var canEdit: Bool {
        model.preference?.consented == true && model.preference?.disclosure != nil
            && model.pendingMessage == nil && !model.isSending && !model.isDeletionPending
    }

    private var options: some View {
        Menu {
            if steeringAvailable, model.supportsSteering {
                Button("Send as steering", systemImage: "arrow.branch") { send(.steer) }
                    .disabled(!model.canSend)
                    .accessibilityHint("Guides the running response, or starts a new turn if it has finished")
            }
            Button("AI privacy information", systemImage: "hand.raised") { showsPrivacy = true }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .foregroundStyle(OfficeTheme.secondaryText)
                .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
        }
        .accessibilityLabel("Message options")
        .accessibilityIdentifier("work.composer.sendOptions")
    }

    private func privacySheet(_ disclosure: AIDisclosure, consented: Bool) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Provider: \(disclosure.provider)").font(.headline)
                    Text(disclosure.purpose)
                    Text(disclosure.data)
                    if consented {
                        Button("Turn off AI messaging", role: .destructive) {
                            Task {
                                await model.withdrawConsent()
                                if model.preference?.consented == false { showsPrivacy = false }
                            }
                        }
                        .disabled(model.isLoading || model.isSending)
                    } else {
                        Button("I understand and agree") {
                            Task {
                                await model.acceptDisclosure()
                                if model.preference?.consented == true { showsPrivacy = false }
                            }
                        }
                        .officeProminentAction()
                        .disabled(model.isLoading)
                    }
                    if let error = model.errorMessage { secondaryText(error) }
                }
                .frame(maxWidth: 540, alignment: .leading)
                .padding(OfficeTheme.pageMargin)
                .frame(maxWidth: .infinity)
            }
            .background(OfficeTheme.canvas)
            .navigationTitle("AI privacy")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Close") { showsPrivacy = false }
                }
            }
        }
    }

    private func secondaryText(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(OfficeTheme.secondaryText)
    }

    private func send(_ mode: ConversationMessageMode) {
        Task {
            if await model.send(mode: mode, onAccepted: dismissKeyboardIfDraftConsumed) { await refreshHistory() }
        }
    }

    private func dismissKeyboardIfDraftConsumed() {
        if model.draft.isEmpty { inputFocused = false }
    }

    private func pendingMessageView(_ pending: PendingConversationMessage) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Message outcome unconfirmed", systemImage: "exclamationmark.arrow.triangle.2.circlepath")
                .font(.headline)
            Text(
                "Check the refreshed history before retrying. Retry reuses the exact saved request "
                    + "and does not create a new message ID."
            )
            .font(.footnote)
            .foregroundStyle(OfficeTheme.secondaryText)
            if pending.mode == .steer {
                Text("Retry keeps the steering mode. If Reagent has not accepted it and is idle, "
                    + "the message starts a new turn.")
                    .font(.footnote)
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
            Text(pending.text)
                .textSelection(.enabled)
            Button(pending.mode == .steer ? "Retry exact steering message" : "Retry exact message") {
                Task {
                    if await model.retry(onAccepted: dismissKeyboardIfDraftConsumed) { await refreshHistory() }
                }
            }
            .officeProminentAction()
            .disabled(!pending.retryable || model.isSending)
            Button("Stop retrying and keep draft", role: .destructive) {
                Task { await model.discardPendingMessage() }
            }
            .disabled(model.isSending)
        }
    }
}

struct ChatComposerSurface<Content: View>: View {
    let isFocused: Bool
    @ViewBuilder let content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: OfficeTheme.panelRadius)
        HStack(alignment: .bottom, spacing: 4) { content }
            .padding(4)
            .background(OfficeTheme.surface, in: shape)
            .overlay {
                shape.strokeBorder(isFocused ? OfficeTheme.accent : OfficeTheme.divider)
                    .allowsHitTesting(false)
            }
    }
}

struct ChatMessageField: View {
    @Binding var text: String

    var body: some View {
        TextField(
            "Message Reagent", text: $text,
            prompt: Text("Message Reagent").foregroundStyle(OfficeTheme.secondaryText),
            axis: .vertical
        )
        .lineLimit(1...5)
        .font(.body)
        .foregroundStyle(OfficeTheme.primaryText)
        .frame(minHeight: OfficeTheme.minimumTarget)
        .accessibilityIdentifier("work.composer.message")
    }
}

struct ChatComposerAction: View {
    @Environment(\.isEnabled) private var isEnabled
    let title: String
    let icon: String
    let prominent: Bool
    let action: () -> Void

    init(_ title: String, icon: String, prominent: Bool = true, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.prominent = prominent
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.body.weight(.semibold))
                .foregroundStyle(isEnabled && prominent ? Color.white : OfficeTheme.secondaryText)
                .frame(width: 36, height: 36)
                .background(isEnabled && prominent ? OfficeTheme.actionFill : OfficeTheme.canvas, in: Circle())
                .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }
}

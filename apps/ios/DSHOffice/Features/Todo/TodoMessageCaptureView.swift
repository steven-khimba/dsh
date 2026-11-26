import SwiftUI

struct TodoMessageCaptureContext {
    let service: any TodoMessageCapturing
    let model: TodoModel
}

private struct TodoMessageCaptureKey: EnvironmentKey {
    static let defaultValue: TodoMessageCaptureContext? = nil
}

extension EnvironmentValues {
    var todoMessageCapture: TodoMessageCaptureContext? {
        get { self[TodoMessageCaptureKey.self] }
        set { self[TodoMessageCaptureKey.self] = newValue }
    }
}

struct TodoMessageCaptureCandidate: Identifiable {
    let conversationID: String
    let sequence: Int
    let suggestedTitle: String

    var id: String { "\(conversationID):\(sequence)" }
}

struct TodoMessageCaptureSheet: View {
    @Environment(\.dismiss) private var dismiss
    let candidate: TodoMessageCaptureCandidate
    let context: TodoMessageCaptureContext
    @State private var title: String
    @State private var state = CaptureState.ready
    @State private var recoveryChecked = false

    init(candidate: TodoMessageCaptureCandidate, context: TodoMessageCaptureContext) {
        self.candidate = candidate
        self.context = context
        _title = State(initialValue: candidate.suggestedTitle)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("To-Do") {
                    TextField("Title", text: $title, axis: .vertical)
                        .lineLimit(2 ... 4)
                        .disabled(state.isSaving || state.isCreated)
                    if cleanTitle.utf16.count > 200 {
                        Text("Use a title of 200 characters or fewer.")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
                Section {
                    Label("Linked to this exact conversation message", systemImage: "link")
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
                status
            }
            .navigationTitle("Add to To-Do")
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(state.isSaving)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(state.isCreated ? "Done" : "Cancel") { dismiss() }
                        .disabled(state.isSaving)
                }
                if !state.isCreated {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Add") { Task { await capture() } }
                            .disabled(!canCapture)
                    }
                }
            }
            .task {
                await context.model.refreshCreateRecovery()
                recoveryChecked = true
            }
            .onDisappear {
                Task { await context.model.refreshCreateRecovery() }
            }
        }
    }

    @ViewBuilder
    private var status: some View {
        switch state {
        case .ready:
            if !recoveryChecked {
                Section { ProgressView("Checking To-Do recovery…") }
            } else if context.model.createRecoveryError != nil {
                Section {
                    Label("To-Do recovery could not be checked.", systemImage: "exclamationmark.circle")
                    Text("Open To-Do and check recovery before adding another task.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
            } else if context.model.pendingCreate != nil {
                Section {
                    Label(
                        "Review the unconfirmed To-Do change before adding another.",
                        systemImage: "exclamationmark.circle"
                    )
                    Text("Open To-Do recovery to retry or discard its exact saved request.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
            }
        case .saving:
            Section { ProgressView("Adding to To-Do…") }
        case let .created(taskTitle):
            Section {
                Label("Added “\(taskTitle)” to To-Do", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(OfficeTheme.primaryText)
                    .accessibilityIdentifier("work.todo-capture.success")
            }
        case let .failed(message, recovery):
            Section {
                Label(message, systemImage: "exclamationmark.circle")
                    .foregroundStyle(OfficeTheme.primaryText)
                switch recovery {
                case .exactRequest:
                    Text("The exact request is saved. Open To-Do recovery to retry it or stop retrying.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                case .checkUnavailable:
                    Text("Open To-Do and check recovery before trying to capture another message.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                case .reopenConversation:
                    Text("Close this window and refresh the conversation before trying again.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
            }
        }
    }

    private var cleanTitle: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canCapture: Bool {
        recoveryChecked && context.model.createRecoveryError == nil && !state.isSaving
            && !cleanTitle.isEmpty && cleanTitle.utf16.count <= 200 && context.model.pendingCreate == nil
    }

    private func capture() async {
        guard canCapture else { return }
        state = .saving
        do {
            let task = try await context.service.capture(
                title: cleanTitle,
                source: TodoSource(
                    type: "message", id: String(candidate.sequence), parentId: candidate.conversationID
                )
            )
            state = .created(task.title)
            await context.model.refreshList()
        } catch {
            await context.model.refreshCreateRecovery()
            state = .failed(
                message: captureFailureMessage(error),
                recovery: recovery(after: error)
            )
        }
    }

    private func recovery(after _: Error) -> CaptureRecovery {
        if context.model.pendingCreate != nil { return .exactRequest }
        if context.model.createRecoveryError != nil { return .checkUnavailable }
        return .reopenConversation
    }

    private func captureFailureMessage(_ error: Error) -> String {
        guard case let APIClientError.server(_, envelope) = error else {
            return context.model.todoMutationMessage(error)
        }
        switch envelope.code {
        case "source_unavailable", "conversation_unavailable":
            return "This message is no longer available to capture."
        case "workspace_changed":
            return "Your private workspace changed while this message was open."
        default:
            return context.model.todoMutationMessage(error)
        }
    }
}

private enum CaptureState {
    case ready
    case saving
    case created(String)
    case failed(message: String, recovery: CaptureRecovery)

    var isSaving: Bool {
        if case .saving = self { return true }
        return false
    }

    var isCreated: Bool {
        if case .created = self { return true }
        return false
    }
}

private enum CaptureRecovery {
    case exactRequest
    case checkUnavailable
    case reopenConversation
}

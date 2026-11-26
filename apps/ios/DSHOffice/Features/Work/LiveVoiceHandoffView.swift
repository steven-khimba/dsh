import SwiftUI

struct LiveVoiceHandoffReviewView: View {
    @Environment(\.dismiss) private var dismiss
    let handoffs: [LiveVoiceHandoff]
    let notice: String?
    let features: OfficeFeatureModels
    let capabilities: OfficeCapabilities

    var body: some View {
        NavigationStack {
            List {
                if let notice { Text(notice).foregroundStyle(OfficeTheme.secondaryText) }
                ForEach(handoffs) { handoff in
                    LiveVoiceHandoffLink(handoff: handoff, features: features, capabilities: capabilities)
                }
            }
            .officeList()
            .navigationTitle("Continue in Reagent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
    }
}

struct LiveVoiceHandoffLink: View {
    let handoff: LiveVoiceHandoff
    let features: OfficeFeatureModels
    let capabilities: OfficeCapabilities

    var body: some View {
        if let webURL {
            Link("\(handoff.label) on web", destination: webURL)
        } else {
            NavigationLink(handoff.label) { target }
        }
    }

    private var webURL: URL? {
        switch handoff.destination {
        case .prospects, .valuations, .scheduled:
            guard let origin = (try? AppConfiguration.bundled())?.apiOrigin,
                  var components = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
            components.fragment = String(handoff.destination.rawValue.dropFirst())
            return components.url
        default:
            return nil
        }
    }

    @ViewBuilder
    private var target: some View {
        switch handoff.destination {
        case .properties where capabilities.propertiesEnabled:
            PropertiesView(model: features.properties)
        case .people where capabilities.peopleEnabled:
            PeopleView(model: features.people)
        case .email:
            if let email = features.email { SharedEmailView(model: email) } else { unavailable }
        case .calendar:
            if let calendar = features.calendar { CalendarView(model: calendar) } else { unavailable }
        case .todo:
            if let todo = features.todo {
                if let title = handoff.todoTitle {
                    LiveVoiceTodoReview(model: todo, title: title, sources: todoSources)
                } else {
                    TodoView(model: todo, sources: todoSources)
                }
            } else {
                unavailable
            }
        case .today:
            if let prompt = handoff.taskPrompt {
                LiveVoiceChatReview(model: features.work, prompt: prompt)
            } else {
                TodayView(model: features.today, workModel: features.work,
                          properties: todoSources.properties, filesModel: features.files)
            }
        default:
            unavailable
        }
    }

    private var unavailable: some View {
        ContentUnavailableView("Unavailable in this workspace", systemImage: "lock")
    }

    private var todoSources: TodoSourceContext {
        TodoSourceContext(
            properties: capabilities.propertiesEnabled ? features.properties.repository : nil,
            people: capabilities.peopleEnabled ? features.people.repository : nil,
            calendar: features.calendar?.service,
            conversations: features.work.repository,
            email: features.email?.service,
            files: features.files?.repository,
            workModel: features.work
        )
    }
}

private struct LiveVoiceTodoReview: View {
    @AccessibilityFocusState(for: .voiceOver) private var recoveryLinkFocused: Bool
    let model: TodoModel
    let sources: TodoSourceContext
    @State private var title: String
    @State private var saved = false
    @State private var attemptedSave = false

    init(model: TodoModel, title: String, sources: TodoSourceContext) {
        self.model = model
        self.sources = sources
        _title = State(initialValue: title)
    }

    var body: some View {
        Form {
            TextField("To-do title", text: $title, axis: .vertical)
            Button("Add to To-Do") {
                Task {
                    attemptedSave = true
                    saved = await model.create(reviewedTitle: title)
                }
            }
                .disabled(!model.canCreate(title: title) || model.loading || saved)
            if model.pendingCreate != nil {
                NavigationLink("Review unconfirmed to-do") { TodoView(model: model, sources: sources) }
                    .accessibilityFocused($recoveryLinkFocused)
            } else if saved {
                NavigationLink("Open To-Do") { TodoView(model: model, sources: sources) }
            } else if let error = model.createRecoveryError {
                Text(error).foregroundStyle(OfficeTheme.secondaryText)
                Button("Check create recovery") { Task { await model.refreshCreateRecovery() } }
            } else if let error = visibleCreateError {
                Text(error).foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .navigationTitle("Review to-do")
        .onChange(of: title) { _, _ in attemptedSave = false }
        .onChange(of: model.pendingCreate?.requestID, initial: true) { _, requestID in
            recoveryLinkFocused = requestID != nil
        }
        .onChange(of: announcedError) { _, error in
            if let error { AccessibilityNotification.Announcement(error).post() }
        }
        .task { await model.load() }
    }

    private var visibleCreateError: String? {
        if TodoModel.isCreateTitleTooLong(title) { return TodoModel.createTitleLengthMessage }
        return (attemptedSave ? model.createError : nil) ?? model.errorMessage
    }

    private var announcedError: String? {
        guard !saved, model.pendingCreate == nil else { return nil }
        return model.createRecoveryError ?? visibleCreateError
    }
}

private struct LiveVoiceChatReview: View {
    let model: WorkModel
    @State private var prompt: String
    @State private var chat: ConversationSummary?
    @State private var isOpening = false
    @State private var failed = false

    init(model: WorkModel, prompt: String) {
        self.model = model
        _prompt = State(initialValue: prompt)
    }

    var body: some View {
        Form {
            TextField("Message draft", text: $prompt, axis: .vertical)
                .lineLimit(3...8)
            Button("Open in a new chat") { isOpening = true }
                .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          || !model.canCreateConversation || isOpening)
            if model.pendingCreation != nil || model.creationRecoveryFailure != nil {
                Text("Review the unconfirmed chat request in Chat before opening another chat.")
            } else if failed {
                Text("Couldn’t open the chat. Try again.").foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .navigationTitle("Review task")
        .task { await model.load() }
        .task(id: isOpening) {
            guard isOpening else { return }
            defer { isOpening = false }
            await openReviewedChat()
        }
        .navigationDestination(item: $chat) { conversation in
            ConversationHistoryView(
                model: ConversationHistoryModel(conversation: conversation, repository: model.repository),
                composeModel: model.composeModel(for: conversation.id, sourceRevision: conversation.revision),
                resultRepository: model.resultRepository
            )
        }
    }

    private func openReviewedChat() async {
        let draft = prompt
        guard let opened = await model.createConversation(), !Task.isCancelled,
              let composer = model.composeModel(for: opened.id, sourceRevision: opened.revision) else {
            failed = true
            return
        }
        composer.draft = draft
        composer.draftChanged()
        chat = opened
    }
}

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
            if let conversationID = handoff.conversationId {
                savedConversation(conversationID)
            } else if let prompt = handoff.taskPrompt {
                LiveVoiceChatReview(model: features.work, prompt: prompt)
            } else {
                TodayView(model: features.today, workModel: features.work,
                          properties: todoSources.properties, filesModel: features.files)
            }
        default:
            unavailable
        }
    }

    private func savedConversation(_ id: String) -> some View {
        let conversation = ConversationSummary(
            id: id, title: "Reagent task", createdAt: 0, eventCount: 0, revision: ""
        )
        return ConversationHistoryView(
            model: ConversationHistoryModel(conversation: conversation, repository: features.work.repository),
            composeModel: features.work.composeModel(for: id), resultRepository: features.work.resultRepository
        )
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
    @State private var draftConversation: ConversationSummary?
    @State private var isOpening = false
    @State private var saveIssue: String?

    init(model: WorkModel, prompt: String) {
        self.model = model
        _prompt = State(initialValue: prompt)
    }

    var body: some View {
        Form {
            TextField("Message draft", text: $prompt, axis: .vertical)
                .lineLimit(3...8)
                .disabled(isOpening)
            Button(isOpening ? "Saving draft…" : "Save draft in Chat") { isOpening = true }
                .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          || (draftConversation == nil && !model.canCreateConversation) || isOpening)
            Text("Open Chat to send this draft and follow its progress.")
                .foregroundStyle(OfficeTheme.secondaryText)
            if model.pendingCreation != nil || model.creationRecoveryFailure != nil {
                Text("Review the unconfirmed chat request in Chat before opening another chat.")
            } else if let saveIssue {
                Text(saveIssue).foregroundStyle(OfficeTheme.secondaryText)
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
        saveIssue = nil
        if draftConversation == nil { draftConversation = await model.createConversation() }
        guard let opened = draftConversation, !Task.isCancelled,
              let composer = model.composeModel(for: opened.id, sourceRevision: opened.revision) else {
            saveIssue = "Couldn’t open the chat. Try again."
            return
        }
        composer.draft = draft
        let saved = await composer.persistDraftNow()
        guard !Task.isCancelled else { return }
        guard saved else {
            saveIssue = composer.draftStatusMessage ?? "Couldn’t confirm the draft was saved. Try again."
            return
        }
        chat = opened
    }
}

struct VoiceCallButtonStyle: ButtonStyle {
    static let destructiveFill = Color(red: 0.77, green: 0.13, blue: 0.19)

    @Environment(\.isEnabled) private var isEnabled
    let fill: Color
    let ink: Color
    var border: Color = .clear
    var height: CGFloat = 48

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(VoiceCallControlFace(fill: fill, ink: ink, border: border, height: height))
            .opacity(isEnabled ? (configuration.isPressed ? 0.75 : 1) : 0.50)
    }
}

struct VoiceCallControlFace: ViewModifier {
    let fill: Color
    let ink: Color
    var border: Color = .clear
    var height: CGFloat = 48

    func body(content: Content) -> some View {
        content
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minHeight: height)
            .foregroundStyle(ink)
            .background(fill, in: RoundedRectangle(cornerRadius: 15))
            .overlay {
                RoundedRectangle(cornerRadius: 15)
                    .strokeBorder(border)
                    .allowsHitTesting(false)
            }
            .contentShape(RoundedRectangle(cornerRadius: 15))
    }
}

struct LiveVoiceValuationCard: View {
    let job: LiveVoiceValuationJob
    let model: WorkModel
    let session: LiveVoiceSession
    let activities: ValuationLiveActivities?
    @State private var transfer: ConversationResultTransfer?
    @State private var reportItem: ConversationTimelineItem?

    private var isRunning: Bool { job.status == .queued || job.status == .running }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                if isRunning {
                    ProgressView().accessibilityHidden(true)
                } else {
                    Image(systemName: job.status == .completed ? "doc.text" : "bubble.left")
                        .foregroundStyle(OfficeTheme.accent)
                        .accessibilityHidden(true)
                }
                Text(title).font(.headline).accessibilityAddTraits(.isHeader)
            }
            if let detail {
                Text(detail)
                    .font(.subheadline)
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
            if let progress = job.progress {
                LiveVoiceValuationProgressView(progress: progress)
            }
            if let batch = job.questions {
                LiveVoiceValuationQuestionCard(batch: batch, session: session)
                    .id("\(job.conversationId)/\(batch.batchId)")
            }
            if let item = reportItem, let transfer, let report = transfer.reference(for: item) {
                ConversationResultActions(item: item, result: report, transfer: transfer)
            }
            if let error = transfer?.failure {
                Text(error).font(.subheadline).foregroundStyle(OfficeTheme.secondaryText)
            }
            NavigationLink {
                chat
            } label: {
                Label("Open in Chat", systemImage: "bubble.left")
                    .frame(minHeight: OfficeTheme.minimumTarget)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("work.liveVoice.valuationChat")
            if let questionsWebURL { ConversationWebLink(url: questionsWebURL) }
            if let activities {
                ValuationActivityControls(job: job, activities: activities)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .officePanel()
        .accessibilityIdentifier("work.liveVoice.valuationJob")
        .task(id: job.referenceId) { await loadReport() }
        .sheet(item: Binding(
            get: { transfer?.destination },
            set: { if $0 == nil { transfer?.close() } }
        )) { destination in
            switch destination {
            case let .preview(presentation):
                NavigationStack {
                    DocumentPresentationView(presentation: presentation)
                        .navigationTitle(presentation.filename)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Close") { transfer?.close() }
                            }
                        }
                }
            case let .export(export):
                ConversationResultPicker(export: export) { transfer?.close() }
            }
        }
        .onDisappear { transfer?.close() }
    }

    private var questionsWebURL: URL? {
        guard job.status == .needsInput, !session.isActive || session.state == .ending,
              let links = model.repository as? any ConversationWebLinkProviding else { return nil }
        return links.webConversationURL(id: job.conversationId)
    }

    private var title: String {
        switch job.status {
        case .queued: "Valuation queued"
        case .running: "Preparing the valuation"
        case .needsInput: "Valuation needs your input"
        case .completed: "Draft valuation report ready"
        case .failed: "Valuation couldn’t finish"
        }
    }

    private var detail: String? {
        switch job.status {
        case .queued: "You can leave the call. The valuation will continue in Chat."
        case .running:
            switch job.stage {
            case "checking_property": "Checking property details"
            case "looking_up_eircode": "Checking the address"
            case "checking_comparables": "Checking comparable sales"
            case "preparing_review": "Preparing the report"
            default: "The valuation continues in Chat after the call."
            }
        case .needsInput:
            if job.questions != nil, session.isActive, session.state != .ending { nil }
            else if questionsWebURL != nil { "Continue the remaining questions in Reagent web." }
            else { "Open the conversation to review the remaining questions." }
        case .completed: job.filename
        case .failed:
            job.modelQuotaReached
                ? "The model service has reached a usage limit. Your valuation brief is saved in Chat."
                : "Open the chat to see what happened."
        }
    }

    private var chat: some View {
        let summary = ConversationSummary(
            id: job.conversationId, title: "Property valuation", createdAt: 0, eventCount: 0, revision: ""
        )
        return ConversationHistoryView(
            model: ConversationHistoryModel(conversation: summary, repository: model.repository),
            composeModel: model.composeModel(for: summary.id),
            resultRepository: model.resultRepository
        )
        .environment(\.liveVoiceAccess, nil)
        .toolbarVisibility(.visible, for: .navigationBar)
    }

    private func loadReport() async {
        reportItem = nil
        transfer?.close()
        transfer = nil
        guard job.status == .completed, job.referenceId != nil, let repository = model.resultRepository else {
            return
        }
        let loader = ConversationResultTransfer(conversationID: job.conversationId, repository: repository)
        var before: Int?
        var seen: Set<Int> = []
        // A new valuation conversation normally exposes its final artefact on the latest page.
        for _ in 0..<10 {
            guard let page = try? await model.repository.history(conversationId: job.conversationId, before: before),
                  page.conversationId == job.conversationId, !Task.isCancelled else { return }
            if let item = page.items.first(where: { item in
                guard let resolved = loader.reference(for: item) else { return false }
                return job.matchesReadyReport(resolved)
            }) {
                reportItem = item
                transfer = loader
                return
            }
            guard let next = page.nextBefore, seen.insert(next).inserted else { return }
            before = next
        }
    }
}

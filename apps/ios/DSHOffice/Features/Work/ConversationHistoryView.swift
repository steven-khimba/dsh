import SwiftUI

struct ConversationHistoryView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.todoMessageCapture) private var todoMessageCapture
    @State private var model: ConversationHistoryModel
    let composeModel: ConversationComposeModel?
    private let focusComposerOnOpen: Bool
    @State private var followsLatest = true
    @State private var resultTransfer: ConversationResultTransfer?
    @State private var queueModel: ConversationQueueModel?
    @State private var captureCandidate: TodoMessageCaptureCandidate?
    private var webURL: URL? { model.webConversationURL }

    init(
        model: ConversationHistoryModel,
        composeModel: ConversationComposeModel? = nil,
        resultRepository: (any ConversationResultServing)? = nil,
        focusComposerOnOpen: Bool = false
    ) {
        _model = State(initialValue: model)
        self.composeModel = composeModel
        self.focusComposerOnOpen = focusComposerOnOpen
        _resultTransfer = State(initialValue: resultRepository.map {
            ConversationResultTransfer(conversationID: model.conversation.id, repository: $0)
        })
    }

    var body: some View {
        let title = valuationTitle
        Group {
            if model.isAccessUnavailable {
                ContentUnavailableView(
                    "Conversation unavailable",
                    systemImage: "lock",
                    description: Text(model.failure ?? "Reopen this conversation after checking your account access.")
                )
            } else {
                transcript
                    .safeAreaInset(edge: .bottom, spacing: 0) { composer }
            }
        }
        .background(OfficeTheme.canvas)
        .overlay {
            if model.isLoading, model.transcriptItems.isEmpty, model.followState == nil {
                ProgressView().accessibilityLabel("Loading conversation history")
            }
        }
        .navigationTitle(title.text)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if !model.hasLoaded { await model.load() }
            composeModel?.updateSourceRevision(model.revision)
            await composeModel?.load()
        }
        .task(id: "\(model.conversation.id):\(scenePhase == .active):\(model.followRefreshID)") {
            if scenePhase == .active { await model.followWhileActive() }
        }
        .toolbar {
            if !model.isAccessUnavailable {
                ToolbarItem(placement: .principal) {
                    ConversationNavigationTitle(title: title.text, subtitle: title.subtitle,
                                                isReconnecting: model.isReconnecting)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    LiveVoiceButton(sourceSessionID: model.conversation.id)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    conversationMenu
                }
            }
        }
        .sheet(isPresented: queuePresented) {
            if let queueModel { ConversationQueueSheet(model: queueModel) }
        }
        .sheet(item: resultDestination) { destination in
            switch destination {
            case let .preview(presentation):
                NavigationStack {
                    DocumentPresentationView(presentation: presentation)
                        .navigationTitle(presentation.filename)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Close") { resultTransfer?.close() }
                            }
                        }
                }
            case let .export(export):
                ConversationResultPicker(export: export) { resultTransfer?.close() }
            }
        }
        .sheet(item: $captureCandidate) { candidate in
            if let todoMessageCapture {
                TodoMessageCaptureSheet(candidate: candidate, context: todoMessageCapture)
            }
        }
        .alert("Result unavailable", isPresented: resultFailure) {
            Button("Close", role: .cancel) {}
        } message: {
            Text(resultTransfer?.failure ?? "The result could not be opened.")
        }
        .onDisappear {
            resultTransfer?.close()
            closeQueue()
        }
        .onChange(of: model.isAccessUnavailable) { _, unavailable in
            if unavailable {
                resultTransfer?.close()
                closeQueue()
                captureCandidate = nil
            }
        }
        .modifier(ConversationWebHandoff(destination: webURL))
    }

    private var conversationMenu: some View {
        Menu("Conversation options", systemImage: "ellipsis") {
            if model.canPresentQueue {
                Button("Pending messages", systemImage: "text.line.last.and.arrowtriangle.forward") {
                    queueModel = model.makeConversationQueueModel()
                }
                .disabled(resultTransfer?.isBusy == true)
                .accessibilityIdentifier("work.conversation.queue")
            }
            if !stopInComposer, let turn = model.stoppableTurn, !model.isStoppingResponse {
                Button("Stop response", systemImage: "stop.circle") {
                    Task { await model.stopResponse(turn) }
                }
                .accessibilityIdentifier("work.conversation.stop")
            }
            if let webURL { ConversationWebLink(url: webURL) }
        }
        .accessibilityIdentifier("work.conversation.options")
    }

    private var stopInComposer: Bool {
        composeModel?.preference?.consented == true && composeModel?.preference?.disclosure != nil
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    transcriptContents
                    Color.clear.frame(height: 1).id("latest-message").accessibilityHidden(true)
                }
                .padding(.horizontal, OfficeTheme.pageMargin)
                .padding(.vertical, 16)
                .frame(maxWidth: 620)
                .frame(maxWidth: .infinity)
            }
            .accessibilityIdentifier("work.conversation.transcript")
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentSize.height - geometry.visibleRect.maxY < 96
            } action: { _, nearBottom in
                followsLatest = nearBottom
            }
            .onChange(of: model.transcriptItems.last?.id) { previous, _ in
                if previous == nil || followsLatest { proxy.scrollTo("latest-message", anchor: .bottom) }
            }
            .onChange(of: model.followState?.assistant) { _, _ in
                if followsLatest { proxy.scrollTo("latest-message", anchor: .bottom) }
            }
            .onChange(of: model.followState?.activeTurn) { _, _ in
                if followsLatest { proxy.scrollTo("latest-message", anchor: .bottom) }
            }
            .onChange(of: model.hasUnavailableTranscriptTail) { _, hasUnavailableTail in
                if hasUnavailableTail, followsLatest { proxy.scrollTo("latest-message", anchor: .bottom) }
            }
            .refreshable {
                await model.load()
                composeModel?.updateSourceRevision(model.revision)
            }
            .overlay(alignment: .bottomTrailing) {
                if !followsLatest {
                    Button {
                        proxy.scrollTo("latest-message", anchor: .bottom)
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.body.weight(.semibold))
                            .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                            .background(OfficeTheme.surface, in: Circle())
                            .overlay { Circle().strokeBorder(OfficeTheme.divider) }
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(OfficeTheme.accent)
                    .accessibilityLabel("Jump to latest message")
                    .padding(OfficeTheme.pageMargin)
                }
            }
        }
    }

    @ViewBuilder
    private var transcriptContents: some View {
        let items = model.transcriptItems
        if model.displayedBefore != nil {
            Button("Load earlier history") { Task { await model.load(reset: false) } }
                .frame(minHeight: OfficeTheme.minimumTarget).disabled(model.isLoading)
        }
        ForEach(ConversationTranscriptBlock.group(items)) { block in
            switch block {
            case let .item(item, suppressedProgress):
                TimelineItemView(
                    item: item,
                    resultTransfer: resultTransfer,
                    captureMessage: captureAction(for: item),
                    webURL: webURL, suppressedProgress: suppressedProgress
                )
            case let .activity(items):
                ConversationActivityTimeline(items: items)
            }
        }
        if let assistant = model.followState?.assistant, !assistant.text.isEmpty {
            LiveAssistantRow(assistant: assistant, webURL: webURL)
        } else if model.followState?.activeTurn != nil || model.followState?.assistant != nil {
            if let notice = workingNotice(lastItem: items.last) {
                ProgressView(notice).font(.footnote).foregroundStyle(OfficeTheme.secondaryText)
            }
        } else if model.hasUnavailableTranscriptTail {
            if let webURL { ConversationWebLink(url: webURL) }
        } else if model.hasLoaded, items.isEmpty, model.displayedBefore == nil, model.failure == nil {
            Text("What can Reagent help with?")
                .font(.title2.weight(.semibold))
                .padding(.top, 24)
        }
        if let notice = model.followNotice, !model.isReconnecting { conversationNotice(notice) }
        if let notice = model.stopNotice { conversationNotice(notice) }
        if let failure = model.failure {
            conversationNotice(failure)
            Button("Try again") { Task { await model.load(reset: model.items.isEmpty) } }
                .frame(minHeight: OfficeTheme.minimumTarget)
        }
    }

    private func workingNotice(lastItem: ConversationTimelineItem?) -> String? {
        if model.isStoppingResponse { return "Stopping response…" }
        if case let .activity(activity) = lastItem, activity.state == .running { return nil }
        return "Reagent is working…"
    }

    private func conversationNotice(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(OfficeTheme.secondaryText)
    }

    @ViewBuilder
    private var composer: some View {
        if let composeModel {
            ConversationComposer(
                model: composeModel,
                steeringAvailable: model.followState?.activeTurn != nil && !model.isReconnecting,
                isStopping: model.isStoppingResponse,
                stopResponse: stopResponseAction,
                focusOnOpen: focusComposerOnOpen
            ) {
                followsLatest = true
                await model.load()
                composeModel.updateSourceRevision(model.revision)
            }
        } else {
            conversationNotice("This conversation is read only.")
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, OfficeTheme.pageMargin)
                .padding(.vertical, 12)
                .background(OfficeTheme.canvas)
        }
    }

    private var stopResponseAction: (() -> Void)? {
        guard let turn = model.stoppableTurn else { return nil }
        return { Task { await model.stopResponse(turn) } }
    }

    private var resultDestination: Binding<ConversationResultDestination?> {
        Binding(get: { resultTransfer?.destination }, set: { if $0 == nil { resultTransfer?.close() } })
    }

    private var resultFailure: Binding<Bool> {
        Binding(get: { resultTransfer?.failure != nil }, set: { if !$0 { resultTransfer?.failure = nil } })
    }

    private var queuePresented: Binding<Bool> {
        Binding(get: { queueModel != nil }, set: { if !$0 { closeQueue() } })
    }

    private func closeQueue() {
        queueModel?.close()
        queueModel = nil
    }

    private func captureAction(for item: ConversationTimelineItem) -> (() -> Void)? {
        guard todoMessageCapture != nil, !item.captureUnavailable,
              case let .message(sequence, _, _, text, _, _, _, _, _) = item else { return nil }
        let title = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return nil }
        return {
            captureCandidate = TodoMessageCaptureCandidate(
                conversationID: model.conversation.id,
                sequence: sequence,
                suggestedTitle: Self.suggestedTodoTitle(title)
            )
        }
    }

    nonisolated static func suggestedTodoTitle(_ text: String) -> String {
        let firstLine = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
        let compact = firstLine.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard compact.utf16.count > 100 else { return compact }
        var shortened = ""
        for character in compact {
            let candidate = shortened + String(character)
            guard candidate.utf16.count <= 99 else { break }
            shortened = candidate
        }
        return shortened.isEmpty ? "Conversation follow-up" : "\(shortened)…"
    }
}

private extension ConversationHistoryView {
    var valuationTitle: (text: String, subtitle: String?) {
        let brief = model.displayedItems.lazy.compactMap { item -> ConversationValuationBrief? in
            guard case let .message(_, _, .user, text, false, _, _, _, _) = item else { return nil }
            return ConversationValuationBrief(message: text)
        }.first
        let title = ConversationValuationBrief.displayTitle(model.conversation.displayTitle, hasBrief: brief != nil)
        return (title, brief?.subtitle)
    }
}

struct ConversationMessageRow: View {
    let role: TimelineRole
    let text: String
    let time: Double?
    let attachments: [TimelineAttachment]
    let textTruncated: Bool
    let voiceTranscriptIncomplete: Bool
    let captureMessage: (() -> Void)?
    let webURL: URL?

    private var isUser: Bool { role == .user }

    var body: some View {
        let brief = isUser && !textTruncated ? ConversationValuationBrief(message: text) : nil
        let isBubble = isUser && brief == nil
        VStack(alignment: isBubble ? .trailing : .leading, spacing: 4) {
            if !isUser {
                Text("Reagent").font(.subheadline.weight(.semibold)).foregroundStyle(OfficeTheme.accent)
            }
            message(brief: brief)
                .padding(.horizontal, isUser ? 12 : 0)
                .padding(.vertical, isUser ? 8 : 0)
                .background(isBubble ? OfficeTheme.accentWash : (isUser ? OfficeTheme.surface : .clear),
                            in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius))
            if let captureMessage {
                Button(action: captureMessage) {
                    Image(systemName: "checkmark.circle")
                        .font(.subheadline)
                        .foregroundStyle(OfficeTheme.secondaryText)
                        .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Add to To-Do")
                .accessibilityHint("Creates a to-do linked to this exact message")
            }
        }
        .padding(.leading, isBubble ? 38 : 0)
        .frame(maxWidth: .infinity, alignment: isBubble ? .trailing : .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(isUser ? "You" : "Reagent")
        .accessibilityHint(time.map { date in
            Date(timeIntervalSince1970: date / 1000).formatted(date: .abbreviated, time: .shortened)
        } ?? "")
    }

    private func message(brief: ConversationValuationBrief?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if !text.isEmpty {
                if role == .assistant {
                    ConversationAssistantMessage(text: text)
                } else if let brief {
                    ConversationValuationBriefView(brief: brief, originalRequest: text)
                } else {
                    Text(text).textSelection(.enabled)
                }
            }
            if voiceTranscriptIncomplete {
                Text("Incomplete voice segment").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
            }
            ForEach(attachments) { attachment in
                Label {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(attachment.name ?? (attachment.kind == "image" ? "Image" : "File"))
                        Text(attachmentDetail(attachment))
                            .font(.caption)
                            .foregroundStyle(OfficeTheme.secondaryText)
                    }
                } icon: {
                    Image(systemName: attachment.kind == "image" ? "photo" : "doc")
                }
                .accessibilityHint("Reference \(attachment.id)")
            }
            if let webURL, textTruncated || !attachments.isEmpty {
                ConversationWebLink(url: webURL)
            } else if textTruncated {
                Text("Message excerpt").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .foregroundStyle(OfficeTheme.primaryText)
    }

    private func attachmentDetail(_ attachment: TimelineAttachment) -> String {
        let size = attachment.bytes.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) }
        return [attachment.mediaType, size].compactMap(\.self).joined(separator: " · ")
    }
}

struct ConversationWebLink: View {
    let url: URL

    var body: some View {
        Link(destination: url) {
            Label("Open in Reagent web", systemImage: "arrow.up.right")
                .font(.footnote.weight(.medium))
                .frame(minHeight: OfficeTheme.minimumTarget, alignment: .leading)
        }
        .accessibilityHint("Opens this conversation in your web workspace")
    }
}

private struct ConversationWebHandoff: ViewModifier {
    @Environment(\.openURL) private var openURL
    @State private var showsFailure = false
    let destination: URL?

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction { url in
                if url == destination {
                    openConversation(url)
                } else {
                    openURL(url)
                }
                return .handled
            })
            .alert("Reagent web did not open", isPresented: $showsFailure) {
                if let destination {
                    Button("Try again") { openConversation(destination) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Your browser did not accept the Reagent link.")
            }
    }

    private func openConversation(_ destination: URL) {
        openURL(destination) { accepted in
            if !accepted { showsFailure = true }
        }
    }
}

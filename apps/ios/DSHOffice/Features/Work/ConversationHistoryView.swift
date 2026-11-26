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
        .navigationTitle(model.conversation.displayTitle)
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
        if model.displayedBefore != nil {
            Button("Load earlier history") { Task { await model.load(reset: false) } }
                .frame(minHeight: OfficeTheme.minimumTarget)
                .disabled(model.isLoading)
        }
        ForEach(model.transcriptItems) { item in
            TimelineItemView(
                item: item, resultTransfer: resultTransfer, captureMessage: captureAction(for: item), webURL: webURL
            )
        }
        if let assistant = model.followState?.assistant, !assistant.text.isEmpty {
            LiveAssistantRow(assistant: assistant, webURL: webURL)
        } else if model.followState?.activeTurn != nil || model.followState?.assistant != nil {
            ProgressView(model.isStoppingResponse ? "Stopping response…" : "Reagent is working…")
                .font(.footnote)
                .foregroundStyle(OfficeTheme.secondaryText)
        } else if model.hasUnavailableTranscriptTail {
            if let webURL { ConversationWebLink(url: webURL) }
        } else if model.hasLoaded, model.transcriptItems.isEmpty, model.displayedBefore == nil, model.failure == nil {
            Text("What can Reagent help with?")
                .font(.title2.weight(.semibold))
                .padding(.top, 24)
        }
        if let notice = model.followNotice { conversationNotice(notice) }
        if let notice = model.stopNotice { conversationNotice(notice) }
        if let failure = model.failure {
            conversationNotice(failure)
            Button("Try again") { Task { await model.load(reset: model.items.isEmpty) } }
                .frame(minHeight: OfficeTheme.minimumTarget)
        }
    }

    private func conversationNotice(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(OfficeTheme.secondaryText)
    }

    @ViewBuilder
    private var composer: some View {
        if let composeModel {
            ConversationComposer(
                model: composeModel,
                steeringAvailable: model.followState?.activeTurn != nil,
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

private struct LiveAssistantRow: View {
    let assistant: ConversationStreamFrame.Assistant
    let webURL: URL?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Reagent")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(OfficeTheme.accent)
            Text(assistant.text)
                .foregroundStyle(OfficeTheme.primaryText)
                .textSelection(.enabled)
            if assistant.textTruncated, let webURL {
                ConversationWebLink(url: webURL)
            }
        }
    }
}

struct TimelineItemView: View {
    let item: ConversationTimelineItem
    var resultTransfer: ConversationResultTransfer?
    var captureMessage: (() -> Void)?
    var webURL: URL?

    init(
        item: ConversationTimelineItem,
        resultTransfer: ConversationResultTransfer? = nil,
        captureMessage: (() -> Void)? = nil,
        webURL: URL? = nil
    ) {
        self.item = item
        self.resultTransfer = resultTransfer
        self.captureMessage = captureMessage
        self.webURL = webURL
    }

    var body: some View {
        switch item {
        case let .message(_, time, role, text, truncated, attachments, _, _, incomplete):
            ConversationMessageRow(
                role: role, text: text, time: time, attachments: attachments,
                textTruncated: truncated, voiceTranscriptIncomplete: incomplete,
                captureMessage: captureMessage, webURL: webURL
            )
        case let .result(_, time, referenceId, filename, contentType, bytes, digest, version, createdAt, attribution):
            VStack(alignment: .leading, spacing: 6) {
                Label(Self.displayName(filename), systemImage: "doc.badge.checkmark")
                    .font(.body.weight(.semibold))
                Text(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))
                    .font(.caption)
                    .foregroundStyle(OfficeTheme.secondaryText)
                if let resultTransfer, let result = resultTransfer.reference(for: item) {
                    ConversationResultActions(item: item, result: result, transfer: resultTransfer)
                    if resultTransfer.openingReferenceID == result.referenceID { ProgressView("Preparing result…") }
                    if !LiveDocumentRepository.canPreviewResult(result), let webURL {
                        ConversationWebLink(url: webURL)
                    }
                }
                DisclosureGroup("File details") {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("\(contentType) · Version \(version)")
                        Text("Reference \(referenceId)")
                        Text("Digest \(digest)")
                        if let attribution {
                            Text(attribution.instructionId.map {
                                "Property \(attribution.propertyId) · Instruction \($0)"
                            } ?? "Property \(attribution.propertyId)")
                        }
                        Text("Created \(timelineDate(createdAt))")
                        if let time { Text(timelineDate(time)) }
                    }
                    .font(.caption)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .textSelection(.enabled)
                }
                .font(.footnote)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .officePanel()
        case .unsupported:
            EmptyView()
        }
    }

    private static func displayName(_ filename: String) -> String {
        let leaf = filename.split(separator: "/").last.map(String.init) ?? "Result"
        return ProtectedDocumentStore.safeExportFilename(leaf)
    }

    private func timelineDate(_ milliseconds: Double) -> String {
        Date(timeIntervalSince1970: milliseconds / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}

private struct ConversationMessageRow: View {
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
        VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
            if !isUser {
                Text("Reagent").font(.subheadline.weight(.semibold)).foregroundStyle(OfficeTheme.accent)
            }
            message
                .padding(.horizontal, isUser ? 14 : 0)
                .padding(.vertical, isUser ? 10 : 0)
                .background(isUser ? OfficeTheme.accentWash : .clear, in: RoundedRectangle(cornerRadius: 16))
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
        .padding(.leading, isUser ? 38 : 0)
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(isUser ? "You" : "Reagent")
        .accessibilityHint(time.map { date in
            Date(timeIntervalSince1970: date / 1000).formatted(date: .abbreviated, time: .shortened)
        } ?? "")
    }

    private var message: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !text.isEmpty {
                Text(text).textSelection(.enabled)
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

private struct ConversationWebLink: View {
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

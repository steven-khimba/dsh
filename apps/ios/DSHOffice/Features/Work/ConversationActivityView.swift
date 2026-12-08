import SwiftUI

struct ConversationNavigationTitle: View {
    let title: String
    let subtitle: String?
    let isReconnecting: Bool
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(spacing: 1) {
            Text(title)
                .font(.headline)
                .lineLimit(1)
                .minimumScaleFactor(0.78)
            if isReconnecting {
                HStack(spacing: 4) {
                    ProgressView().controlSize(.mini)
                    Text("Reconnecting…").font(.caption)
                }
                .foregroundStyle(colorScheme == .dark ? .orange : Color(red: 0.56, green: 0.29, blue: 0.04))
                .transition(.opacity)
                .accessibilityHidden(true)
            } else if let subtitle, !dynamicTypeSize.isAccessibilitySize {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 240)
        .animation(.easeInOut(duration: 0.2), value: isReconnecting)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityTitle)
        .accessibilityIdentifier(isReconnecting ? "work.conversation.reconnecting" : "work.conversation.title")
    }

    private var accessibilityTitle: String {
        if isReconnecting { return "\(title), reconnecting" }
        return [title, subtitle].compactMap(\.self).joined(separator: ", ")
    }
}

struct ConversationActivityTimeline: View {
    let items: [ConversationActivity]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expansionOverride: Bool?
    @State private var detailExpansion: [String: Bool] = [:]

    private var title: String {
        return items.contains { $0.kind == .webSearch } ? "Research" : "Activity"
    }

    private var isExpanded: Bool {
        expansionOverride ?? items.contains { $0.state == .running }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if isExpanded {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, activity in
                        ConversationActivityRow(
                            activity: activity, showsDivider: index < items.count - 1,
                            detailExpanded: Binding(
                                get: { detailExpansion[activity.id] },
                                set: { detailExpansion[activity.id] = $0 }
                            )
                        )
                    }
                }
                .transition(.opacity)
            }
        }
        .padding(.horizontal, 12)
        .background(ChatAppearance.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay {
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(ChatAppearance.divider)
                .allowsHitTesting(false)
        }
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        Button {
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                expansionOverride = !isExpanded
            }
        } label: {
            HStack(spacing: 8) {
                Text(title).font(.subheadline.weight(.medium))
                if !isExpanded, let running = items.last(where: { $0.state == .running }) {
                    ProgressView().controlSize(.mini).accessibilityHidden(true)
                    Text(running.title).font(.caption).lineLimit(1)
                } else if !isExpanded {
                    Text("\(items.count) step\(items.count == 1 ? "" : "s")")
                        .font(.caption)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.semibold))
                    .rotationEffect(.degrees(isExpanded ? 0 : -90))
            }
            .foregroundStyle(OfficeTheme.secondaryText)
            .frame(minHeight: OfficeTheme.minimumTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(isExpanded ? "Collapse \(title.lowercased())" : "Expand \(title.lowercased())")
        .accessibilityIdentifier("work.conversation.activity")
    }
}

private struct ConversationActivityRow: View {
    let activity: ConversationActivity
    let showsDivider: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicType
    @Binding var detailExpanded: Bool?

    private var detail: String? {
        guard activity.kind != .thinking, let detail = activity.detail, !detail.isEmpty else { return nil }
        return detail
    }

    private var isDetailVisible: Bool {
        detail != nil && (detailExpanded ?? (activity.state == .running))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if detail != nil {
                Button {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                        detailExpanded = !isDetailVisible
                    }
                } label: { label }
                .buttonStyle(.plain)
                .accessibilityLabel(accessibilityLabel)
                .accessibilityHint(isDetailVisible ? "Collapses details" : "Shows details")
                .accessibilityIdentifier("work.conversation.activity.row.\(activity.id)")
            } else {
                label
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(accessibilityLabel)
                    .accessibilityIdentifier("work.conversation.activity.row.\(activity.id)")
            }
            if isDetailVisible, let detail {
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 34)
                    .padding(.trailing, 8)
                    .padding(.bottom, 10)
                    .transition(.opacity)
                    .accessibilityIdentifier("work.conversation.activity.detail.\(activity.id)")
            }
            if showsDivider {
                Divider().padding(.leading, 34).accessibilityHidden(true)
            }
        }
    }

    private var label: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(OfficeTheme.accent)
                .frame(width: 24, height: 24)
                .background(OfficeTheme.accentWash, in: Circle())
                .accessibilityHidden(true)
            let layout = dynamicType.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(alignment: .center, spacing: 8))
            layout {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(OfficeTheme.primaryText)
                    if let summary {
                        Text(summary).font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 6) {
                    status
                    if detail != nil {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(isDetailVisible ? 90 : 0))
                            .foregroundStyle(OfficeTheme.secondaryText)
                    }
                }
            }
            .padding(.vertical, 7)
            .frame(minHeight: OfficeTheme.minimumTarget)
        }
        .contentShape(Rectangle())
    }

    private var title: String {
        switch activity.kind {
        case .thinking: "Thinking"
        case .webSearch where activity.title == "Web page fetch": "Source pages"
        default: activity.title
        }
    }

    private var icon: String {
        switch activity.kind {
        case .thinking: "brain.head.profile"
        case .webSearch: activity.title == "Web page fetch" ? "globe" : "magnifyingglass"
        case .tool: "terminal"
        case .subagent: "person.2"
        }
    }

    private var summary: String? {
        if let summary = activity.summary, !summary.isEmpty { return summary }
        if activity.kind == .thinking, let duration = activity.durationMs {
            return duration < 1_000 ? "Less than 1 sec" : "\(duration / 1_000) sec"
        }
        return nil
    }

    private var stateLabel: String {
        switch activity.state {
        case .running: "Running"
        case .completed: "Complete"
        case .failed: "Failed"
        case .interrupted: "Stopped"
        }
    }

    private var accessibilityLabel: String {
        [title, summary, stateLabel].compactMap(\.self).joined(separator: ", ")
    }

    @ViewBuilder private var status: some View {
        if activity.state == .running {
            ProgressView()
                .controlSize(.mini)
                .accessibilityHidden(true)
        } else if activity.state == .completed {
            Image(systemName: "checkmark")
                .font(.caption.weight(.semibold))
                .foregroundStyle(OfficeTheme.accent)
                .accessibilityHidden(true)
        } else {
            Text(stateLabel)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(OfficeTheme.secondaryText)
        }
    }
}

struct LiveAssistantRow: View {
    let assistant: ConversationStreamFrame.Assistant
    let webURL: URL?

    var body: some View {
        let content = ConversationWebProgress.liveContent(assistant.text, isTruncated: assistant.textTruncated)
        VStack(alignment: .leading, spacing: 12) {
            if !content.steps.isEmpty {
                ConversationActivityTimeline(items: content.steps.map { step in
                    ConversationActivity(
                        id: "live-hosted:\(assistant.attemptId):\(step)", sequence: assistant.startedAfterSequence + 1,
                        time: nil, kind: .webSearch, state: .running, title: step.title, detail: nil,
                        summary: nil, durationMs: nil
                    )
                })
            }
            if !content.text.isEmpty {
                ConversationAssistantMessage(text: content.text)
            }
            if assistant.textTruncated, let webURL { ConversationWebLink(url: webURL) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Reagent")
    }
}

struct TimelineItemView: View {
    let item: ConversationTimelineItem
    var resultTransfer: ConversationResultTransfer?
    var captureMessage: (() -> Void)?
    var webURL: URL?
    var suppressedProgress: Set<ConversationWebProgress>

    init(
        item: ConversationTimelineItem,
        resultTransfer: ConversationResultTransfer? = nil,
        captureMessage: (() -> Void)? = nil,
        webURL: URL? = nil,
        suppressedProgress: Set<ConversationWebProgress> = []
    ) {
        self.item = item
        self.resultTransfer = resultTransfer
        self.captureMessage = captureMessage
        self.webURL = webURL
        self.suppressedProgress = suppressedProgress
    }

    var body: some View {
        switch item {
        case let .message(_, time, role, text, truncated, attachments, _, _, incomplete):
            ConversationMessageRow(
                role: role,
                text: role == .assistant ? ConversationWebProgress.remove(suppressedProgress, from: text) : text,
                time: time, attachments: attachments,
                textTruncated: truncated, voiceTranscriptIncomplete: incomplete,
                captureMessage: captureMessage, webURL: webURL
            )
        case let .result(_, time, referenceId, filename, contentType, bytes, digest, version, createdAt, attribution):
            resultView(
                time: time, referenceId: referenceId, filename: filename, contentType: contentType,
                bytes: bytes, digest: digest, version: version, createdAt: createdAt, attribution: attribution
            )
        case let .activity(activity):
            ConversationActivityTimeline(items: [activity])
        case .unsupported:
            EmptyView()
        }
    }

    private func resultView(
        time: Double?, referenceId: String, filename: String, contentType: String,
        bytes: Int, digest: String, version: Int, createdAt: Double, attribution: TimelineAttribution?
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            resultHeader(filename: filename, contentType: contentType, bytes: bytes)
            resultActions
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
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ChatAppearance.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay {
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(ChatAppearance.divider)
                .allowsHitTesting(false)
        }
    }

    private func resultHeader(filename: String, contentType: String, bytes: Int) -> some View {
        let isWord = contentType == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        let size = ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
        return HStack(spacing: 10) {
            Image(systemName: "doc.text")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 32, height: 36)
                .background(OfficeTheme.actionFill, in: RoundedRectangle(cornerRadius: 8))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(Self.displayName(filename))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(OfficeTheme.primaryText)
                Text(isWord ? "Word document · \(size)" : size)
                    .font(.caption)
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
        }
    }

    @ViewBuilder private var resultActions: some View {
        if let resultTransfer, let result = resultTransfer.reference(for: item) {
            ConversationResultActions(item: item, result: result, transfer: resultTransfer)
            if resultTransfer.openingReferenceID == result.referenceID { ProgressView("Preparing result…") }
            if !LiveDocumentRepository.canPreviewResult(result), let webURL {
                ConversationWebLink(url: webURL)
            }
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

struct ConversationAssistantMessage: View {
    let text: String

    var body: some View {
        let content = ConversationAssistantContent(text)
        VStack(alignment: .leading, spacing: 10) {
            if !content.body.isEmpty {
                Text(ConversationAssistantContent.markdown(content.body))
                    .font(.body)
                    .lineSpacing(3)
                    .foregroundStyle(OfficeTheme.primaryText)
                    .textSelection(.enabled)
            }
            if !content.sources.isEmpty {
                DisclosureGroup {
                    ForEach(content.sources.indices, id: \.self) { index in
                        let source = content.sources[index]
                        Link(destination: source.url) {
                            Label(source.title, systemImage: "arrow.up.right")
                                .font(.footnote)
                                .frame(minHeight: OfficeTheme.minimumTarget, alignment: .leading)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } label: {
                    Label("Sources (\(content.sources.count))", systemImage: "globe")
                        .font(.subheadline.weight(.semibold))
                        .frame(minHeight: OfficeTheme.minimumTarget, alignment: .leading)
                }
                .tint(OfficeTheme.accent)
                .padding(.horizontal, 12)
                .background(ChatAppearance.surface, in: RoundedRectangle(cornerRadius: 14))
                .overlay {
                    RoundedRectangle(cornerRadius: 14)
                        .strokeBorder(ChatAppearance.divider)
                        .allowsHitTesting(false)
                }
                .accessibilityIdentifier("work.conversation.sources")
            }
        }
    }
}

struct ConversationValuationBriefView: View {
    let brief: ConversationValuationBrief
    let originalRequest: String

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 8) {
                if let subject = brief.subject { Text(subject) }
                if let address = brief.address, address != brief.subject { Text(address) }
                if let eircode = brief.eircode { Text(eircode) }
                if let propertyType = brief.propertyType { Text(propertyType) }
                if let details = brief.details { Text(details) }
                DisclosureGroup("Original request") {
                    Text(originalRequest).textSelection(.enabled)
                }
            }
            .font(.footnote)
            .foregroundStyle(OfficeTheme.primaryText)
            .textSelection(.enabled)
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text("Valuation brief").font(.subheadline.weight(.semibold))
                Text([brief.purpose, brief.inspectionScope].compactMap(\.self).joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
            .frame(minHeight: OfficeTheme.minimumTarget, alignment: .leading)
        }
        .tint(OfficeTheme.accent)
        .accessibilityIdentifier("work.conversation.valuation-brief")
    }
}

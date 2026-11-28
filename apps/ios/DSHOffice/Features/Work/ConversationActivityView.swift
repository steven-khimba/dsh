import SwiftUI

struct ConversationNavigationTitle: View {
    let title: String
    let isReconnecting: Bool
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 1) {
            Text(title).font(.headline).lineLimit(1)
            if isReconnecting {
                HStack(spacing: 4) {
                    ProgressView().controlSize(.mini)
                    Text("Reconnecting…").font(.caption)
                }
                .foregroundStyle(colorScheme == .dark ? .orange : Color(red: 0.56, green: 0.29, blue: 0.04))
                .transition(.opacity)
                .accessibilityIdentifier("work.conversation.reconnecting")
            }
        }
        .animation(.easeInOut(duration: 0.2), value: isReconnecting)
        .accessibilityElement(children: .combine)
    }
}

enum ConversationTranscriptBlock: Identifiable {
    case item(ConversationTimelineItem)
    case activity([ConversationActivity])

    var id: String {
        switch self {
        case let .item(item): item.id
        case let .activity(items): "activity:\(items.first?.id ?? "empty")"
        }
    }

    static func group(_ items: [ConversationTimelineItem]) -> [Self] {
        var blocks: [Self] = []
        var activities: [ConversationActivity] = []
        func appendActivities() {
            guard !activities.isEmpty else { return }
            blocks.append(.activity(activities))
            activities.removeAll(keepingCapacity: true)
        }
        for item in items {
            if case let .activity(activity) = item {
                activities.append(activity)
            } else {
                appendActivities()
                blocks.append(.item(item))
            }
        }
        appendActivities()
        return blocks
    }
}

struct ConversationActivityTimeline: View {
    let items: [ConversationActivity]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = true
    @State private var detailVisibility: [String: Bool] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if isExpanded {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, activity in
                        activityRow(activity, hasNext: index < items.count - 1)
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        Button {
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { isExpanded.toggle() }
        } label: {
            HStack(spacing: 8) {
                Text("Activity").font(.headline).foregroundStyle(OfficeTheme.primaryText)
                if !isExpanded, let currentActivityText {
                    Text(currentActivityText)
                        .font(.caption)
                        .foregroundStyle(OfficeTheme.secondaryText)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.semibold))
                    .rotationEffect(.degrees(isExpanded ? 0 : -90))
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
            .frame(minHeight: OfficeTheme.minimumTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(isExpanded ? "Collapse activity" : "Expand activity")
        .accessibilityValue(isExpanded ? "" : currentActivityText ?? "")
        .accessibilityIdentifier("work.conversation.activity")
    }

    private func activityRow(_ activity: ConversationActivity, hasNext: Bool) -> some View {
        let canExpand = activity.kind != .thinking && activity.detail?.isEmpty == false
        let showsDetail = canExpand && (detailVisibility[activity.id] ?? (activity.state == .running))
        return VStack(alignment: .leading, spacing: 0) {
            if canExpand {
                Button {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                        detailVisibility[activity.id] = !showsDetail
                    }
                } label: {
                    activityLabel(activity, drawsRail: hasNext || showsDetail, canExpand: true,
                                  showsDetail: showsDetail)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(activityAccessibilityLabel(activity))
                .accessibilityHint(showsDetail ? "Collapses details" : "Shows details")
                .accessibilityIdentifier("work.conversation.activity.row.\(activity.id)")
            } else {
                activityLabel(activity, drawsRail: hasNext, canExpand: false,
                              showsDetail: showsDetail)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(activityAccessibilityLabel(activity))
                    .accessibilityIdentifier("work.conversation.activity.row.\(activity.id)")
            }
            if showsDetail, activity.kind != .thinking, let detail = activity.detail, !detail.isEmpty {
                activityDetail(activity, detail: detail)
            }
        }
        .overlay(alignment: .bottom) {
            if hasNext {
                Rectangle().fill(OfficeTheme.divider).frame(height: 1).padding(.leading, 40)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }

    private func activityLabel(
        _ activity: ConversationActivity,
        drawsRail: Bool,
        canExpand: Bool,
        showsDetail: Bool
    ) -> some View {
        HStack(spacing: 10) {
            activityIcon(activity.kind, drawsRail: drawsRail)
            Text(activity.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(OfficeTheme.primaryText)
                .lineLimit(1)
            Spacer(minLength: 8)
            if let trailing = trailingText(for: activity) {
                Text(trailing)
                    .font(.subheadline)
                    .foregroundStyle(activity.state == .running ? OfficeTheme.accent : OfficeTheme.secondaryText)
                    .lineLimit(1)
            }
            if canExpand {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .rotationEffect(.degrees(showsDetail ? 90 : 0))
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .frame(minHeight: OfficeTheme.minimumTarget)
        .contentShape(Rectangle())
    }

    private func activityDetail(_ activity: ConversationActivity, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            ActivityDetailBranch().frame(width: 30, height: 22)
            Circle()
                .fill(activity.state == .running ? OfficeTheme.accent : OfficeTheme.secondaryText)
                .frame(width: 7, height: 7)
                .padding(.top, 6)
            Text(detail)
                .font(.footnote)
                .foregroundStyle(OfficeTheme.primaryText)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.bottom, 6)
        .transition(.opacity.combined(with: .move(edge: .top)))
        .accessibilityIdentifier("work.conversation.activity.detail.\(activity.id)")
    }

    private func activityIcon(_ kind: ConversationActivity.Kind, drawsRail: Bool) -> some View {
        Image(systemName: iconName(for: kind))
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(OfficeTheme.secondaryText)
            .frame(width: 30, height: OfficeTheme.minimumTarget)
            .overlay(alignment: .bottom) {
                if drawsRail {
                    Rectangle().fill(OfficeTheme.divider).frame(width: 1, height: 11)
                }
            }
            .accessibilityHidden(true)
    }

    private var currentActivityText: String? {
        let current = items.last(where: { $0.state == .running }) ?? items.last
        guard let current else { return nil }
        return current.detail?.isEmpty == false ? current.detail : current.title
    }

    private func iconName(for kind: ConversationActivity.Kind) -> String {
        switch kind {
        case .thinking: "ellipsis.bubble"
        case .webSearch: "globe"
        case .tool: "cylinder"
        case .subagent: "arrow.triangle.branch"
        }
    }

    private func trailingText(for activity: ConversationActivity) -> String? {
        if activity.state == .running { return activity.kind == .thinking ? nil : "Running" }
        if let summary = activity.summary, !summary.isEmpty { return summary }
        if activity.kind == .thinking, let duration = activity.durationMs {
            let seconds = duration / 1_000
            return seconds == 0 ? "<1 sec" : "\(seconds) sec"
        }
        return switch activity.state {
        case .failed: "Failed"
        case .interrupted: "Stopped"
        case .running, .completed: nil
        }
    }

    private func activityAccessibilityLabel(_ activity: ConversationActivity) -> String {
        [activity.title, trailingText(for: activity)].compactMap(\.self).joined(separator: ", ")
    }
}

private struct ActivityDetailBranch: View {
    var body: some View {
        Canvas { context, size in
            var path = Path()
            path.move(to: CGPoint(x: size.width / 2, y: 0))
            path.addLine(to: CGPoint(x: size.width / 2, y: size.height / 2))
            path.addQuadCurve(
                to: CGPoint(x: size.width, y: size.height),
                control: CGPoint(x: size.width / 2, y: size.height)
            )
            context.stroke(path, with: .color(OfficeTheme.divider), lineWidth: 1)
        }
        .accessibilityHidden(true)
    }
}

struct LiveAssistantRow: View {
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
        VStack(alignment: .leading, spacing: 6) {
            Label(Self.displayName(filename), systemImage: "doc.badge.checkmark")
                .font(.body.weight(.semibold))
            Text(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))
                .font(.caption)
                .foregroundStyle(OfficeTheme.secondaryText)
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
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .officePanel()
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

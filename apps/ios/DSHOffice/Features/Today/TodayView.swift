import SwiftUI

struct TodayView: View {
    @Bindable var model: TodayModel
    let workModel: WorkModel?
    let properties: (any PropertyServing)?
    let filesModel: FilesModel?

    init(
        model: TodayModel,
        workModel: WorkModel? = nil,
        properties: (any PropertyServing)? = nil,
        filesModel: FilesModel? = nil
    ) {
        self.model = model
        self.workModel = workModel
        self.properties = properties
        self.filesModel = filesModel
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                TimelineView(.everyMinute) { context in
                    Text(context.date, format: .dateTime.weekday(.wide).day().month(.wide))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
                if let workModel {
                    NavigationLink {
                        WorkView(model: workModel, filesModel: filesModel)
                    } label: {
                        Label("Conversations", systemImage: "bubble.left.and.bubble.right")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(OfficeTheme.accent)
                            .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .accessibilityIdentifier("today.openConversations")
                }
                VStack(alignment: .leading, spacing: 0) {
                    attentionSection
                    sectionDivider
                    workSection
                    sectionDivider
                    scheduleSection
                }
                .padding(.horizontal, OfficeTheme.pageMargin)
                .officePanel()
            }
            .padding(OfficeTheme.pageMargin)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .background(OfficeTheme.canvas)
        .navigationTitle("Today")
        .accessibilityIdentifier("screen.today")
        .task { await model.loadAll() }
        .refreshable { await model.loadAll() }
    }

    private var sectionDivider: some View {
        Rectangle()
            .fill(OfficeTheme.divider)
            .frame(height: 1)
            .accessibilityHidden(true)
    }

    private var attentionSection: some View {
        SectionContainer(title: "Up next", systemImage: "list.bullet", privacyLabel: "Shared") {
            if let response = model.attention.value {
                if response.items.isEmpty {
                    EmptySection(message: "Everything is up to date.")
                } else {
                    ForEach(response.items) { item in
                        if let properties {
                            NavigationLink {
                                PropertyDetailView(
                                    model: PropertyDetailModel(id: item.propertyId, repository: properties),
                                    workModel: workModel,
                                    roomPlanUploader: properties as? any RoomPlanEvidenceUploading
                                )
                            } label: {
                                LinkedRow(title: item.address, detail: item.action)
                            }
                            .buttonStyle(OfficeRowButtonStyle())
                            .accessibilityIdentifier("today.property.\(item.propertyId)")
                        } else {
                            ReadOnlyRow(title: item.address, detail: item.action)
                        }
                    }
                }
                if response.attentionIncomplete == true {
                    Text("This is a partial preview covering \(response.attentionScanned ?? 0) properties.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
                SectionRefreshStatus(state: model.attention) { await model.loadAttention() }
            } else if case let .failed(message) = model.attention {
                SectionFailure(message: message) { await model.loadAttention() }
            } else {
                LoadingRows()
            }
        }
    }

    private var scheduleSection: some View {
        SectionContainer(title: "Scheduled deliveries", systemImage: "calendar") {
            if let response = model.schedule.value {
                if response.items.isEmpty {
                    EmptySection(message: "No scheduled deliveries in the next seven days.")
                } else {
                    ForEach(response.items) { item in
                        ReadOnlyRow(
                            title: item.title,
                            detail: item.running ? "Delivery in progress" : scheduleDetail(item)
                        )
                    }
                }
                SectionRefreshStatus(state: model.schedule) { await model.loadSchedule() }
            } else if case let .failed(message) = model.schedule {
                SectionFailure(message: message) { await model.loadSchedule() }
            } else {
                LoadingRows()
            }
        }
    }

    private var workSection: some View {
        SectionContainer(title: "Continue working", systemImage: "briefcase", privacyLabel: "Private") {
            if let response = model.work.value {
                if response.items.isEmpty, (response.drafts ?? []).isEmpty {
                    EmptySection(message: "Your recent conversations and drafts will appear here.")
                } else {
                    ForEach(response.items) { item in
                        conversationRow(item, draft: chatDraft(for: item, in: response))
                        recentFileLinks(item)
                    }
                    ForEach(standaloneDrafts(in: response)) { draft in
                        draftRow(draft)
                    }
                }
                if response.propertyDraftsUnavailable == true {
                    Text("Some property drafts are temporarily unavailable.")
                        .font(.footnote)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
                SectionRefreshStatus(state: model.work) { await model.loadWork() }
            } else if case let .failed(message) = model.work {
                SectionFailure(message: message) { await model.loadWork() }
            } else {
                LoadingRows()
            }
        }
    }

    @ViewBuilder
    private func recentFileLinks(_ item: TodayWorkItem) -> some View {
        if let files = filesModel?.repository {
            ForEach(item.files) { file in
                if let id = UUID(uuidString: file.id) {
                    NavigationLink {
                        LinkedWorkspaceFileView(id: id, title: file.filename, repository: files)
                    } label: {
                        Label(file.filename, systemImage: "doc")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(OfficeTheme.accent)
                            .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(OfficeRowButtonStyle())
                    .accessibilityHint("Opens a file preview")
                    .accessibilityIdentifier("today.file.\(item.id).\(file.id)")
                }
            }
        }
    }

    private func scheduleDetail(_ item: TodayScheduleItem) -> String {
        guard let scheduledAt = item.scheduledAt else { return "Delivered to chat" }
        let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(scheduledAt))
            ?? (try? Date.ISO8601FormatStyle().parse(scheduledAt))
        guard let date, let timeZone = TimeZone(identifier: item.timezone) else {
            return "Next delivery \(scheduledAt) (\(item.timezone))"
        }
        let format = Date.FormatStyle(timeZone: timeZone).weekday(.abbreviated).day().month(.abbreviated)
            .hour().minute().timeZone(.specificName(.short))
        if date < .now {
            return "Scheduled for \(date.formatted(format.year()))"
        }
        return "Next delivery \(date.formatted(format))"
    }

    private func relativeDate(milliseconds: Double) -> String {
        Date(timeIntervalSince1970: milliseconds / 1000).formatted(.relative(presentation: .named))
    }

    private func chatDraft(for item: TodayWorkItem, in response: TodayWorkResponse) -> TodayDraftSummary? {
        response.drafts?.first { $0.kind == "chat" && $0.resourceId == item.id }
    }

    private func standaloneDrafts(in response: TodayWorkResponse) -> [TodayDraftSummary] {
        let conversationIDs = Set(response.items.map(\.id))
        return (response.drafts ?? []).filter {
            $0.kind != "chat" || $0.resourceId.map { !conversationIDs.contains($0) } != false
        }
    }

    @ViewBuilder
    private func conversationRow(_ item: TodayWorkItem, draft: TodayDraftSummary?) -> some View {
        let updatedAt = max(item.updatedAt, (draft?.updatedAt ?? 0) * 1_000)
        let detail = draft == nil
            ? relativeDate(milliseconds: updatedAt)
            : "Private draft · \(relativeDate(milliseconds: updatedAt))"
        if let workModel {
            NavigationLink {
                conversationHistory(id: item.id, title: item.title, updatedAt: updatedAt, workModel: workModel)
            } label: {
                LinkedRow(title: item.title, detail: detail)
            }
            .buttonStyle(OfficeRowButtonStyle())
            .accessibilityIdentifier("today.conversation.\(item.id)")
        } else {
            ReadOnlyRow(title: item.title, detail: detail)
        }
    }

    @ViewBuilder
    private func draftRow(_ draft: TodayDraftSummary) -> some View {
        let detail = relativeDate(milliseconds: draft.updatedAt * 1_000)
        if draft.kind == "chat", let id = draft.resourceId, let workModel {
            NavigationLink {
                conversationHistory(
                    id: id, title: draft.title, updatedAt: draft.updatedAt * 1_000, workModel: workModel
                )
            } label: {
                LinkedRow(title: draft.title, detail: "Private draft · \(detail)")
            }
            .buttonStyle(OfficeRowButtonStyle())
            .accessibilityIdentifier("today.draft.\(draft.id)")
        } else if let fragment = draft.exactWebFragment, let url = webURL(fragment: fragment) {
            Link(destination: url) {
                LinkedRow(title: draft.title, detail: "Open in Reagent web · \(detail)")
            }
            .buttonStyle(OfficeRowButtonStyle())
            .accessibilityIdentifier("today.draft.\(draft.id)")
        } else {
            ReadOnlyRow(title: draft.title, detail: "Available in Reagent web · \(detail)")
        }
    }

    private func conversationHistory(
        id: String, title: String, updatedAt: Double, workModel: WorkModel
    ) -> some View {
        ConversationHistoryView(
            model: ConversationHistoryModel(
                conversation: ConversationSummary(
                    id: id, title: title, createdAt: updatedAt, eventCount: 0, revision: "today"
                ),
                repository: workModel.repository
            ),
            composeModel: workModel.composeModel(for: id),
            resultRepository: workModel.resultRepository
        )
    }

    private func webURL(fragment: String) -> URL? {
        guard let origin = (try? AppConfiguration.bundled())?.apiOrigin else { return nil }
        var components = URLComponents(url: origin.appending(path: "account"), resolvingAgainstBaseURL: false)
        components?.fragment = fragment
        return components?.url
    }
}

private struct SectionContainer<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    let systemImage: String
    let privacyLabel: String?
    @ViewBuilder let content: Content

    init(title: String, systemImage: String, privacyLabel: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.systemImage = systemImage
        self.privacyLabel = privacyLabel
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            content
                .padding(.leading, dynamicTypeSize.isAccessibilitySize ? 0 : 34)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 15)
    }

    @ViewBuilder
    private var header: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 6) {
                headerTitle
                privacy
            }
        } else {
            HStack(spacing: 10) {
                headerTitle
                Spacer(minLength: 0)
                privacy.fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private var headerTitle: some View {
        HStack(spacing: 10) {
            OfficeIcon(systemImage: systemImage, size: 24)
            Text(title)
                .font(.headline)
                .foregroundStyle(OfficeTheme.primaryText)
                .accessibilityAddTraits(.isHeader)
        }
    }

    @ViewBuilder
    private var privacy: some View {
        if let privacyLabel {
            Text(privacyLabel)
                .font(.caption)
                .foregroundStyle(OfficeTheme.secondaryText)
        }
    }
}

private struct LoadingRows: View {
    var body: some View {
        ProgressView()
            .frame(maxWidth: .infinity, minHeight: 64)
            .accessibilityLabel("Loading")
    }
}

private struct EmptySection: View {
    let message: String
    var body: some View {
        Text(message)
            .font(.subheadline)
            .foregroundStyle(OfficeTheme.secondaryText)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 4)
    }
}

private struct ReadOnlyRow: View {
    let title: String
    let detail: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.body.weight(.semibold)).foregroundStyle(OfficeTheme.primaryText)
            Text(detail).font(.subheadline).foregroundStyle(OfficeTheme.secondaryText)
        }
        .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct LinkedRow: View {
    let title: String
    let detail: String

    var body: some View {
        HStack {
            ReadOnlyRow(title: title, detail: detail)
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(OfficeTheme.accent)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }
}

private struct SectionFailure: View {
    let message: String
    let retry: @MainActor () async -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(message, systemImage: "exclamationmark.circle").foregroundStyle(OfficeTheme.primaryText)
            Button("Try again") { Task { await retry() } }.buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SectionRefreshStatus<Value: Sendable>: View {
    let state: SectionLoadState<Value>
    let retry: @MainActor () async -> Void

    var body: some View {
        if state.isRefreshing {
            ProgressView()
                .controlSize(.small)
                .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget, alignment: .leading)
                .accessibilityLabel("Refreshing")
        } else if let message = state.refreshFailure {
            VStack(alignment: .leading, spacing: 8) {
                Label(message, systemImage: "arrow.clockwise.circle")
                    .font(.footnote)
                    .foregroundStyle(OfficeTheme.secondaryText)
                Button("Try refresh again") { Task { await retry() } }
                    .buttonStyle(.bordered)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("today.refresh-failure")
        }
    }
}

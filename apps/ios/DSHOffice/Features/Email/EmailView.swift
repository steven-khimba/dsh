import SwiftUI

struct SharedEmailView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showingMailboxes = false
    @Bindable var model: SharedEmailModel

    var body: some View {
        Group {
            if let message = model.selectedMessage {
                SharedMailboxReader(detail: message)
            } else {
                inbox
            }
        }
        .background(OfficeTheme.canvas)
        .navigationTitle(model.selectedMessage == nil ? "Shared email" : "Message")
        .navigationBarTitleDisplayMode(dynamicTypeSize.isAccessibilitySize ? .inline : .automatic)
        .navigationBarBackButtonHidden(model.selectedMessage != nil)
        .toolbar {
            if model.selectedMessage != nil {
                ToolbarItem(placement: .topBarLeading) {
                    Button { model.closeMessage() } label: { Label("Back to shared inbox", systemImage: "chevron.left")
                    }
                }
            }
        }
        .task { if model.capability == .loading { await model.load() } }
        .sheet(isPresented: $showingMailboxes) { mailboxPicker }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("screen.shared-email")
    }

    @ViewBuilder private var inbox: some View {
        switch model.capability {
        case .loading where model.messages.isEmpty:
            ProgressView("Loading shared email")
        case .notConfigured:
            capabilityView(
                "No shared inbox configured",
                icon: "tray",
                message: "An agency owner can choose the shared inboxes in Reagent web Settings.",
                destination: .agency,
                destinationLabel: "Open shared inbox settings"
            )
        case .authorisationRequired:
            capabilityView(
                "Shared email access required",
                icon: "lock",
                message:
                model.errorMessage ?? "Connect Microsoft 365 and grant shared email read access in Settings.",
                destination: .connections,
                destinationLabel: "Open Microsoft connection settings"
            )
        case let .unavailable(message):
            capabilityView("Shared email unavailable", icon: "exclamationmark.triangle", message: message)
        default:
            List {
                if let mailbox = model.selectedMailbox {
                    Section { mailboxButton(mailbox) }
                }
                if model.loading, model.messages.isEmpty {
                    ProgressView("Loading shared inbox")
                        .frame(maxWidth: .infinity)
                        .listRowBackground(Color.clear)
                } else if model.messages.isEmpty, let error = model.errorMessage {
                    ContentUnavailableView {
                        Label("Shared inbox unavailable", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Try again") { Task { await model.refresh() } }
                            .buttonStyle(.bordered)
                    }
                    .listRowBackground(Color.clear)
                } else if model.messages.isEmpty {
                    ContentUnavailableView(
                        "Inbox is empty",
                        systemImage: "tray",
                        description: Text("No messages were returned for this shared inbox.")
                    )
                    .listRowBackground(Color.clear)
                } else {
                    Section {
                        ForEach(model.messages) { message in
                            Button { Task { await model.open(message) } } label: { messageRow(message) }
                                .buttonStyle(.plain)
                                .disabled(model.loading || model.reading)
                                .accessibilityIdentifier("email.message.\(message.id)")
                        }
                        if model.nextCursor != nil {
                            Button(model.loadingMore ? "Loading…" : "Load more") { Task { await model.loadMore() } }
                                .disabled(model.loading || model.loadingMore).frame(maxWidth: .infinity)
                        }
                    }
                }
            }
            .officeList()
            .refreshable { await model.refresh() }
            .safeAreaInset(edge: .bottom) {
                if let error = model.errorMessage, !model.messages.isEmpty {
                    Text(error).font(.footnote).foregroundStyle(.red).padding(10)
                        .frame(maxWidth: .infinity).background(.regularMaterial)
                }
            }
        }
    }

    private func mailboxButton(_ mailbox: SharedMailboxAddress) -> some View {
        Button { showingMailboxes = true } label: {
            HStack(spacing: 10) {
                Text(mailbox.label)
                    .font(.subheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .frame(minHeight: OfficeTheme.minimumTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(OfficeTheme.accent)
        .disabled(model.loading || model.reading)
        .accessibilityLabel("Shared inbox, \(mailbox.label)")
        .accessibilityHint("Shows shared inboxes and their addresses")
        .accessibilityIdentifier("email.mailbox-picker")
    }

    private var mailboxPicker: some View {
        NavigationStack {
            List(model.mailboxes) { mailbox in
                let selected = mailbox.id == model.selectedMailboxId
                Button {
                    showingMailboxes = false
                    if !selected { Task { await model.selectMailbox(mailbox.id) } }
                } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(mailbox.label)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(OfficeTheme.primaryText)
                            Text(mailbox.address)
                                .font(.subheadline)
                                .foregroundStyle(OfficeTheme.secondaryText)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if selected {
                            Image(systemName: "checkmark")
                                .foregroundStyle(OfficeTheme.accent)
                                .accessibilityHidden(true)
                        }
                    }
                    .frame(minHeight: OfficeTheme.minimumTarget)
                    .contentShape(Rectangle())
                    .accessibilityElement(children: .combine)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
            .officeList()
            .navigationTitle("Shared inboxes")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showingMailboxes = false }
                }
            }
        }
    }

    private func messageRow(_ message: SharedMailboxMessage) -> some View {
        let useLeadingProgress = dynamicTypeSize.isAccessibilitySize
        let opening = model.readingMessageId == message.id
        return HStack(alignment: .top, spacing: useLeadingProgress ? 8 : 12) {
            Group {
                if useLeadingProgress, opening {
                    ProgressView().controlSize(.mini)
                } else {
                    Circle()
                        .fill(message.unread ? OfficeTheme.accent : .clear)
                        .frame(width: 8, height: 8)
                }
            }
            .frame(width: useLeadingProgress ? 14 : 8, height: 16, alignment: .center)
            .padding(.top, 7)
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(message.displaySubject)
                    .font(.body.weight(message.unread ? .semibold : .medium))
                    .foregroundStyle(OfficeTheme.primaryText)
                    .fixedSize(horizontal: false, vertical: true)
                Text(message.displaySender)
                    .font(.subheadline)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
                if let date = message.receivedDate {
                    Text(date.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption)
                        .foregroundStyle(OfficeTheme.secondaryText)
                }
                Text(message.snippet)
                    .font(.subheadline)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 3)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !useLeadingProgress {
                Group {
                    if opening { ProgressView() }
                    else {
                        Image(systemName: "chevron.right")
                            .font(.caption)
                            .foregroundStyle(OfficeTheme.secondaryText)
                    }
                }
                .frame(width: 20)
                .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
        .padding(.vertical, 6)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(messageAccessibilityLabel(message))
        .accessibilityValue(messageAccessibilityValue(message))
        .accessibilityHint("Opens the message")
    }

    private func messageAccessibilityLabel(_ message: SharedMailboxMessage) -> String {
        let date = message.receivedDate?.formatted(date: .abbreviated, time: .shortened)
        return [message.displaySubject, message.displaySender, date, message.snippet]
            .compactMap { $0 }
            .joined(separator: ", ")
    }

    private func messageAccessibilityValue(_ message: SharedMailboxMessage) -> String {
        let readState = message.unread ? "Unread" : "Read"
        return model.readingMessageId == message.id ? "\(readState), opening" : readState
    }

    private func capabilityView(
        _ title: String,
        icon: String,
        message: String,
        destination: SharedEmailSettingsSection? = nil,
        destinationLabel: String? = nil
    ) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: icon)
        } description: {
            Text(message)
        } actions: {
            if let destination, let destinationLabel,
               let url = SharedEmailWebDestination.settings(destination) {
                Link(destinationLabel, destination: url)
                    .officeProminentAction()
                    .accessibilityIdentifier("email.settings.\(destination.rawValue)")
            }
            Button("Try again") { Task { await model.load() } }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("email.retry")
        }
    }
}

struct SharedMailboxReader: View {
    let detail: SharedMailboxMessageDetail

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(detail.message.displaySubject)
                    .font(.title2.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                VStack(alignment: .leading, spacing: 12) {
                    SharedMailboxMetadataField(label: "From", value: detail.message.displaySender)
                    if let to = detail.to, !to.isEmpty {
                        SharedMailboxMetadataField(label: "To", value: to)
                    }
                    if let date = detail.message.receivedDate {
                        SharedMailboxMetadataField(
                            label: "Received",
                            value: date.formatted(date: .complete, time: .shortened)
                        )
                    }
                }
                .textSelection(.enabled)
                Divider()
                Text(messageBody(detail))
                    .font(.body).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                Text("Plain-text view · External content is not loaded")
                    .font(.caption).foregroundStyle(OfficeTheme.secondaryText).padding(.top, 8)
            }
            .padding(OfficeTheme.pageMargin)
        }
    }

    private func messageBody(_ detail: SharedMailboxMessageDetail) -> String {
        guard let text = detail.text, !text.isEmpty else { return "(Empty message body)" }
        return text
    }
}

private struct SharedMailboxMetadataField: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(OfficeTheme.secondaryText)
            Text(value)
                .font(.subheadline)
                .foregroundStyle(OfficeTheme.primaryText)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

enum SharedEmailSettingsSection: String {
    case agency
    case connections

    var routeFragment: String {
        switch self {
        case .agency: "settings/agency"
        case .connections: "connections"
        }
    }
}

enum SharedEmailWebDestination {
    static func settings(_ section: SharedEmailSettingsSection) -> URL? {
        guard let origin = (try? AppConfiguration.bundled())?.apiOrigin else { return nil }
        return settings(section, origin: origin)
    }

    static func settings(_ section: SharedEmailSettingsSection, origin: URL) -> URL? {
        var components = URLComponents(
            url: origin.appending(path: "account"),
            resolvingAgainstBaseURL: false
        )
        components?.fragment = section.routeFragment
        return components?.url
    }
}

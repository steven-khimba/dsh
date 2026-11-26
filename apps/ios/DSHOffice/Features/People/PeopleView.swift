import SwiftUI
import UIKit

struct PeopleView: View {
    @Bindable var model: PeopleModel

    private var query: Binding<String> {
        Binding(get: { model.query }, set: { model.query = $0 })
    }

    var body: some View {
        content
            .navigationTitle("People")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    directoryMenu
                }
            }
            .searchable(
                text: query,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Search \(model.selectedSection.title.lowercased())"
            )
            .onSubmit(of: .search) { Task { await model.loadCurrent() } }
            .onChange(of: model.query) { oldValue, newValue in
                if model.selectedSection.kind != nil, !oldValue.isEmpty, newValue.isEmpty {
                    Task { await model.loadCurrent() }
                }
            }
            .task(id: model.selectedSection) { await model.loadCurrent() }
    }

    private var directoryMenu: some View {
        Menu {
            Picker("Directory", selection: $model.selectedSection) {
                ForEach(PeopleSection.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.inline)
        } label: {
            HStack(spacing: 5) {
                Text(model.selectedSection.title)
                    .font(.headline)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(OfficeTheme.primaryText)
            .frame(minHeight: OfficeTheme.minimumTarget)
        }
        .menuIndicator(.hidden)
        .accessibilityLabel("Directory")
        .accessibilityValue(model.selectedSection.title)
        .accessibilityIdentifier("people.directory-menu")
    }

    @ViewBuilder
    private var content: some View {
        if model.selectedSection == .staff {
            staffList
        } else if model.current.loaded, model.current.records.isEmpty,
                  !model.current.loading, model.current.failure == nil {
            ContentUnavailableView.search(text: model.current.query)
        } else {
            List {
                ForEach(model.current.records) { record in
                    NavigationLink {
                        PartyDetailView(model: PartyDetailModel(id: record.id, repository: model.repository))
                    } label: {
                        PartyRow(record: record)
                    }
                }
                if model.current.nextCursor != nil {
                    Button("Load more") { Task { await model.loadCurrent(reset: false) } }
                        .disabled(model.current.loading)
                }
                if let failure = model.current.failure {
                    Text(failure).foregroundStyle(.red)
                    Button("Try again") { Task { await model.loadCurrent() } }
                }
            }
            .officeList()
            .contentMargins(.top, 0, for: .scrollContent)
            .overlay {
                if model.current.loading, model.current.records.isEmpty {
                    ProgressView().accessibilityLabel("Loading \(model.selectedSection.title)")
                }
            }
        }
    }

    @ViewBuilder
    private var staffList: some View {
        let filtered = model.staff.filter {
            model.query.isEmpty || $0.name.localizedCaseInsensitiveContains(model.query)
        }
        if model.staffLoaded, filtered.isEmpty, model.staffFailure == nil {
            ContentUnavailableView.search(text: model.query)
        } else {
            List {
                ForEach(filtered) { member in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(member.name).font(.headline)
                        if let email = member.email { Text(email) }
                        if let phone = member.phone { Text(phone) }
                        if !member.roles.isEmpty { Text(member.roles.joined(separator: " · ")) }
                    }
                    .font(.subheadline)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .accessibilityElement(children: .combine)
                }
                if let failure = model.staffFailure {
                    Text(failure).foregroundStyle(.red)
                    Button("Try again") { Task { await model.loadStaff() } }
                }
                Section { Text("Staff details are read only.").foregroundStyle(OfficeTheme.secondaryText) }
            }
            .officeList()
            .contentMargins(.top, 0, for: .scrollContent)
            .overlay {
                if model.staffLoading, model.staff.isEmpty {
                    ProgressView().accessibilityLabel("Loading staff")
                }
            }
        }
    }
}

private struct PartyRow: View {
    let record: PartyRecord
    var body: some View {
        HStack(spacing: 12) {
            OfficeIcon(systemImage: kindIcon)
            VStack(alignment: .leading, spacing: 4) {
                Text(record.name).font(.headline).foregroundStyle(OfficeTheme.primaryText)
                Text(kindLabel).font(.subheadline).foregroundStyle(OfficeTheme.secondaryText)
                if record.archivedAt != nil {
                    Text("Archived").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
                }
            }
        }
        .padding(.vertical, 6)
        .frame(minHeight: OfficeTheme.minimumTarget)
        .accessibilityElement(children: .combine)
    }

    private var kindLabel: String {
        switch record.kind {
        case .person: "Person"
        case .organisation: "Organisation"
        case .partyGroup: "Group"
        }
    }

    private var kindIcon: String {
        switch record.kind {
        case .person: "person"
        case .organisation: "building.2"
        case .partyGroup: "person.2"
        }
    }
}

struct PartyDetailView: View {
    @Bindable var model: PartyDetailModel

    var body: some View {
        Group {
            if let detail = model.detail {
                PartyFactsView(detail: detail)
            } else if let failure = model.failure {
                ContentUnavailableView {
                    Label("Unable to load People record", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure)
                } actions: {
                    Button("Try again") { Task { await model.load() } }
                }
            } else {
                ProgressView().accessibilityLabel("Loading People record")
            }
        }
        .task { if model.detail == nil { await model.load() } }
    }
}

struct PartyFactsView: View {
    let detail: PartyDetailResult

    var body: some View {
        List {
            Section("Contact details") {
                ForEach(Array((detail.record.data.emails ?? []).enumerated()), id: \.offset) { _, contact in
                    ContactActionRow(contact: contact, kind: .email)
                }
                ForEach(Array((detail.record.data.telephones ?? []).enumerated()), id: \.offset) { _, contact in
                    ContactActionRow(contact: contact, kind: .phone)
                }
                if (detail.record.data.emails ?? []).isEmpty, (detail.record.data.telephones ?? []).isEmpty {
                    Text("No contact details recorded.").foregroundStyle(OfficeTheme.secondaryText)
                }
            }
            if !(detail.record.data.addresses ?? []).isEmpty {
                Section("Addresses") {
                    ForEach(
                        Array((detail.record.data.addresses ?? []).enumerated()),
                        id: \.offset
                    ) { _, address in
                        Text(addressText(address))
                            .foregroundStyle(OfficeTheme.primaryText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            Section("Connected records") {
                if detail.linkedParties.isEmpty {
                    Text("No connected records.").foregroundStyle(OfficeTheme.secondaryText)
                } else {
                    ForEach(detail.linkedParties) { linked in
                        OfficeFactRow(
                            label: linked.kind.replacingOccurrences(of: "_", with: " ").capitalized,
                            value: linked.name
                        )
                    }
                }
            }
            Section {
                Text("Contact details are read only.")
                    .foregroundStyle(OfficeTheme.secondaryText)
                if let blocked = detail.archiveBlockedReason {
                    Text(blocked).foregroundStyle(OfficeTheme.secondaryText)
                }
            }
        }
        .officeList()
        .navigationTitle(detail.record.name)
    }

    private func addressText(_ address: PostalAddress) -> String {
        (address.lines + [address.localityOrTownland, address.townOrCity, address.countyOrRegion, address.postalCode]
            .compactMap(\.self))
            .joined(separator: ", ")
    }
}

private enum ContactActionKind {
    case email
    case phone

    var fallbackLabel: String {
        switch self {
        case .email: "Email"
        case .phone: "Phone"
        }
    }
}

enum PeopleContactAction {
    case email
    case call
    case message

    var title: String {
        switch self {
        case .email: "Email"
        case .call: "Call"
        case .message: "Message"
        }
    }

    var systemImage: String {
        switch self {
        case .email: "envelope"
        case .call: "phone"
        case .message: "message"
        }
    }

    func url(for contact: String) -> URL? {
        let value = contact.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        switch self {
        case .email:
            let parts = value.split(separator: "@", omittingEmptySubsequences: false)
            guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty }),
                  !value.contains(where: { $0.isWhitespace || ",;<>".contains($0) }) else { return nil }
            var components = URLComponents()
            components.scheme = "mailto"
            components.path = value
            return components.url
        case .call, .message:
            let digits = "0123456789"
            guard !(value.hasPrefix("+") && value.contains("(0)")),
                  value.allSatisfy({ digits.contains($0) || $0.isWhitespace || "()+-.".contains($0) }) else {
                return nil
            }
            let dialable = value.filter { digits.contains($0) || $0 == "+" }
            let number = dialable.hasPrefix("+") ? dialable.dropFirst() : dialable[...]
            guard !number.isEmpty, number.allSatisfy({ digits.contains($0) }) else { return nil }
            let scheme = self == .call ? "tel" : "sms"
            return URL(string: "\(scheme):\(dialable)")
        }
    }
}

private struct ContactActionRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.openURL) private var openURL
    let contact: ContactPoint
    let kind: ContactActionKind

    var body: some View {
        Group {
            switch kind {
            case .email:
                HStack(spacing: 4) {
                    emailContact
                    copyButton(showTitle: false)
                }
            case .phone:
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 8) {
                        fact
                        ViewThatFits(in: .horizontal) {
                            phoneActions(showTitles: true)
                            phoneActions(showTitles: false)
                        }
                    }
                } else {
                    HStack(spacing: 4) {
                        fact
                        phoneActions(showTitles: false)
                    }
                }
            }
        }
        .buttonStyle(.borderless)
        .accessibilityElement(children: .contain)
    }

    private var fact: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(contact.label ?? kind.fallbackLabel)
                .foregroundStyle(OfficeTheme.secondaryText)
            Text(contact.value)
                .foregroundStyle(OfficeTheme.primaryText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var emailContact: some View {
        let action = PeopleContactAction.email
        if let url = action.url(for: contact.value) {
            Button { openURL(url) } label: {
                HStack(spacing: 4) {
                    fact
                    actionIcon(action.systemImage)
                }
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Email \(contact.value)")
        } else {
            fact
        }
    }

    private func phoneActions(showTitles: Bool) -> some View {
        HStack(spacing: 4) {
            phoneButton(.call, showTitle: showTitles)
            phoneButton(.message, showTitle: showTitles)
            copyButton(showTitle: showTitles)
        }
    }

    @ViewBuilder
    private func phoneButton(_ action: PeopleContactAction, showTitle: Bool) -> some View {
        if let url = action.url(for: contact.value) {
            Button { openURL(url) } label: {
                if showTitle {
                    Label(action.title, systemImage: action.systemImage)
                        .frame(minHeight: OfficeTheme.minimumTarget)
                } else {
                    actionIcon(action.systemImage)
                }
            }
            .accessibilityLabel("\(action.title) \(contact.value)")
        }
    }

    private func copyButton(showTitle: Bool) -> some View {
        Button {
            UIPasteboard.general.string = contact.value
        } label: {
            if showTitle {
                Label("Copy", systemImage: "doc.on.doc")
                    .frame(minHeight: OfficeTheme.minimumTarget)
            } else {
                actionIcon("doc.on.doc")
            }
        }
        .accessibilityLabel("Copy \(contact.value)")
    }

    private func actionIcon(_ systemImage: String) -> some View {
        Image(systemName: systemImage)
            .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
            .contentShape(Rectangle())
    }
}

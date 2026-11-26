import SwiftUI

struct MoreView: View {
    let calendarModel: CalendarModel?
    let todoModel: TodoModel?
    let emailModel: SharedEmailModel?
    let todoSources: TodoSourceContext
    let openSettings: () -> Void

    init(
        calendarModel: CalendarModel? = nil,
        todoModel: TodoModel? = nil,
        emailModel: SharedEmailModel? = nil,
        todoSources: TodoSourceContext = TodoSourceContext(),
        openSettings: @escaping () -> Void = {}
    ) {
        self.calendarModel = calendarModel
        self.todoModel = todoModel
        self.emailModel = emailModel
        self.todoSources = todoSources
        self.openSettings = openSettings
    }

    var body: some View {
        List {
            Section("Workspace") {
                workspaceLinks
            }
            Section("Account") {
                Button(action: openSettings) {
                    MoreDestinationLabel(title: "Settings", systemImage: "gearshape")
                }
                .accessibilityIdentifier("more.Settings")
            }
        }
        .officeList()
        .navigationTitle("More")
        .accessibilityIdentifier("screen.more")
    }

    @ViewBuilder
    private var workspaceLinks: some View {
        NavigationLink {
            if let todoModel {
                TodoView(model: todoModel, sources: todoSources)
            } else {
                unavailable(title: "To-Do")
            }
        } label: {
            MoreDestinationLabel(title: "To-Do", systemImage: "checklist")
        }
        .accessibilityIdentifier("more.To-Do")

        NavigationLink {
            if let calendarModel {
                CalendarView(model: calendarModel)
            } else {
                unavailable(title: "Calendar")
            }
        } label: {
            MoreDestinationLabel(title: "Calendar", systemImage: "calendar")
        }
        .accessibilityIdentifier("more.Calendar")

        NavigationLink {
            if let emailModel {
                SharedEmailView(model: emailModel)
            } else {
                unavailable(title: "Email")
            }
        } label: {
            MoreDestinationLabel(title: "Email", systemImage: "envelope")
        }
        .accessibilityIdentifier("more.Email")
    }

    private func unavailable(title: String) -> some View {
        PlaceholderDirectoryView(
            title: title,
            emptyTitle: title,
            emptyMessage: "This authorised workspace feature is being connected."
        )
    }
}

private struct MoreDestinationLabel: View {
    let title: String
    let systemImage: String

    var body: some View {
        HStack(spacing: 12) {
            OfficeIcon(systemImage: systemImage)
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundStyle(OfficeTheme.primaryText)
        }
        .frame(minHeight: OfficeTheme.minimumTarget)
    }
}

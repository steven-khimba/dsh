import SwiftUI

struct AppShellView: View {
    @Bindable var model: AppModel
    let todayModel: TodayModel?
    let workModel: WorkModel?
    let propertiesModel: PropertiesModel?
    let peopleModel: PeopleModel?
    let filesModel: FilesModel?
    let calendarModel: CalendarModel?
    let todoModel: TodoModel?
    let emailModel: SharedEmailModel?
    let openSettings: () -> Void
    @State private var todayPath: [AppRoute] = []
    @State private var workPath: [AppRoute] = []
    @State private var propertiesPath: [AppRoute] = []
    @State private var peoplePath: [AppRoute] = []
    @State private var morePath: [AppRoute] = []

    init(
        model: AppModel,
        todayModel: TodayModel? = nil,
        workModel: WorkModel? = nil,
        propertiesModel: PropertiesModel? = nil,
        peopleModel: PeopleModel? = nil,
        filesModel: FilesModel? = nil,
        calendarModel: CalendarModel? = nil,
        todoModel: TodoModel? = nil,
        emailModel: SharedEmailModel? = nil,
        openSettings: @escaping () -> Void = {}
    ) {
        self.model = model
        self.todayModel = todayModel
        self.workModel = workModel
        self.propertiesModel = propertiesModel
        self.peopleModel = peopleModel
        self.filesModel = filesModel
        self.calendarModel = calendarModel
        self.todoModel = todoModel
        self.emailModel = emailModel
        self.openSettings = openSettings
    }

    var body: some View {
        TabView(selection: $model.selectedDestination) {
            ForEach(model.capabilities.primaryDestinations) { destination in
                Tab(destination.title, systemImage: destination.systemImage, value: destination) {
                    NavigationStack(path: path(for: destination)) {
                        destinationView(destination)
                            .environment(\.todoMessageCapture, todoMessageCapture)
                            .navigationBarTitleDisplayMode(.inline)
                            .toolbar {
                                ToolbarItem(placement: .topBarLeading) {
                                    AccountToolbarButton(model: model, openSettings: openSettings)
                                }
                            }
                            .navigationDestination(for: AppRoute.self) { route in
                                routeDestination(route)
                            }
                    }
                    .accessibilityIdentifier("tab.\(destination.rawValue)")
                }
            }
        }
        .tabBarMinimizeBehavior(.never)
        .tint(OfficeTheme.accent)
        .task(id: model.navigationRequest?.id) {
            handleNavigationRequest()
        }
    }

    @ViewBuilder
    private func destinationView(_ destination: PrimaryDestination) -> some View {
        switch destination {
        case .today:
            if let todayModel {
                TodayView(
                    model: todayModel,
                    workModel: workModel,
                    properties: model.capabilities.propertiesEnabled ? propertiesModel?.repository : nil,
                    filesModel: filesModel
                )
            } else {
                PlaceholderDirectoryView(
                    title: destination.title,
                    emptyTitle: "Sign in to continue",
                    emptyMessage: "Today will load after your secure session and agency are available."
                )
            }
        case .properties:
            if let propertiesModel {
                PropertiesView(
                    model: propertiesModel,
                    workModel: workModel,
                    showsAssignedInspections: model.profile?.crmScope == .full
                )
            } else {
                PlaceholderDirectoryView(
                    title: destination.title,
                    emptyTitle: "Sign in to continue",
                    emptyMessage: "Properties will load after your secure session and agency are available."
                )
            }
        case .people:
            if let peopleModel {
                PeopleView(model: peopleModel)
            } else {
                PlaceholderDirectoryView(
                    title: destination.title,
                    emptyTitle: "Sign in to continue",
                    emptyMessage: "People will load after your secure session and agency are available."
                )
            }
        case .more:
            MoreView(
                calendarModel: calendarModel,
                todoModel: todoModel,
                emailModel: emailModel,
                todoSources: todoSources,
                openSettings: openSettings
            )
        case .work:
            if let workModel {
                WorkView(model: workModel, filesModel: filesModel)
            } else {
                PlaceholderDirectoryView(
                    title: destination.title,
                    emptyTitle: "Sign in to continue",
                    emptyMessage: "Your conversations will load after your secure session and workspace are available."
                )
            }
        }
    }

    @ViewBuilder
    private func routeDestination(_ route: AppRoute) -> some View {
        switch route {
        case let .conversation(id):
            if let workModel {
                ConversationHistoryView(
                    model: ConversationHistoryModel(
                        conversation: ConversationSummary(
                            id: id, title: "Conversation", createdAt: 0, eventCount: 0, revision: ""
                        ),
                        repository: workModel.repository
                    ),
                    composeModel: workModel.composeModel(for: id),
                    resultRepository: workModel.resultRepository
                )
            } else {
                ContentUnavailableView(
                    "Conversation unavailable",
                    systemImage: "lock",
                    description: Text("Reopen this conversation after checking your account access.")
                )
            }
        }
    }

    private func path(for destination: PrimaryDestination) -> Binding<[AppRoute]> {
        switch destination {
        case .today: $todayPath
        case .work: $workPath
        case .properties: $propertiesPath
        case .people: $peoplePath
        case .more: $morePath
        }
    }

    private func handleNavigationRequest() {
        guard let request = model.navigationRequest else { return }
        defer { model.consumeNavigationRequest(request.id) }
        guard let scope = model.workspaceScope,
              scope.organisationId == request.scopedRoute.organisationID,
              scope.workspaceId == request.scopedRoute.workspaceID,
              model.capabilities.primaryDestinations.contains(request.scopedRoute.route.destination) else { return }
        model.selectedDestination = request.scopedRoute.route.destination
        switch request.scopedRoute.route.destination {
        case .today: todayPath = [request.scopedRoute.route]
        case .work: workPath = [request.scopedRoute.route]
        case .properties: propertiesPath = [request.scopedRoute.route]
        case .people: peoplePath = [request.scopedRoute.route]
        case .more: morePath = [request.scopedRoute.route]
        }
    }

    private var todoSources: TodoSourceContext {
        TodoSourceContext(
            properties: model.capabilities.propertiesEnabled ? propertiesModel?.repository : nil,
            people: model.capabilities.peopleEnabled ? peopleModel?.repository : nil,
            calendar: calendarModel?.service,
            conversations: workModel?.repository,
            email: emailModel?.service,
            files: filesModel?.repository,
            workModel: workModel
        )
    }

    private var todoMessageCapture: TodoMessageCaptureContext? {
        guard let todoModel,
              let service = todoModel.service as? any TodoMessageCapturing else { return nil }
        return TodoMessageCaptureContext(service: service, model: todoModel)
    }
}

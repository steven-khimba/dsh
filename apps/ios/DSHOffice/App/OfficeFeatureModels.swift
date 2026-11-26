import Foundation

@MainActor
struct OfficeFeatureModels {
    let today: TodayModel
    let work: WorkModel
    let properties: PropertiesModel
    let people: PeopleModel
    let files: FilesModel?
    let calendar: CalendarModel?
    let todo: TodoModel?
    let email: SharedEmailModel?
    let liveVoice: LiveVoiceAccess?

    static func live(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userId: String,
        organisationId: String,
        workspaceId: String,
        operationJournal: OperationJournal,
        baseURL: URL,
        documentStore: ProtectedDocumentStore,
        draftStore: PrivateDraftStore
    ) -> OfficeFeatureModels {
        let documents = LiveDocumentRepository(
            api: api, baseURL: baseURL, tokens: tokens, userID: userId,
            organisationID: organisationId, workspaceID: workspaceId, store: documentStore
        )
        let conversationCompose = liveConversationCompose(
            api: api, tokens: tokens, userID: userId, organisationID: organisationId,
            workspaceID: workspaceId, operationJournal: operationJournal, draftStore: draftStore
        )
        return OfficeFeatureModels(
            today: TodayModel(repository: LiveTodayRepository(
                api: api,
                tokens: tokens,
                organisationId: organisationId
            )),
            work: liveWork(
                api: api, tokens: tokens, userID: userId, organisationID: organisationId,
                workspaceID: workspaceId, operationJournal: operationJournal,
                composeRepository: conversationCompose,
                results: documents
            ),
            properties: PropertiesModel(repository: LivePropertyRepository(
                api: api,
                tokens: tokens,
                organisationId: organisationId
            )),
            people: PeopleModel(repository: LivePeopleRepository(
                api: api,
                tokens: tokens,
                organisationId: organisationId
            )),
            files: FilesModel(repository: documents),
            calendar: CalendarModel(service: CalendarRepository(
                api: api,
                tokens: tokens,
                organisationId: organisationId
            )),
            todo: liveTodo(
                api: api, tokens: tokens, userID: userId, organisationID: organisationId,
                workspaceID: workspaceId, operationJournal: operationJournal,
                composeRepository: conversationCompose
            ),
            email: SharedEmailModel(service: SharedEmailRepository(
                api: api,
                tokens: tokens,
                organisationId: organisationId
            )),
            liveVoice: LiveVoiceAccess(
                api: api, tokens: tokens, organisationID: organisationId,
                workspaceID: workspaceId, privacy: conversationCompose
            )
        )
    }

    private static func liveConversationCompose(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userID: String,
        organisationID: String,
        workspaceID: String,
        operationJournal: OperationJournal,
        draftStore: PrivateDraftStore
    ) -> LiveConversationComposeRepository {
        LiveConversationComposeRepository(
            api: api, tokens: tokens, userID: userID, organisationID: organisationID,
            workspaceID: workspaceID, operationJournal: operationJournal, draftStore: draftStore
        )
    }

    private static func liveTodo(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userID: String,
        organisationID: String,
        workspaceID: String,
        operationJournal: OperationJournal,
        composeRepository: LiveConversationComposeRepository
    ) -> TodoModel {
        TodoModel(
            service: TodoRepository(
                api: api, tokens: tokens, userId: userID, organisationId: organisationID,
                workspaceId: workspaceID, operationJournal: operationJournal
            ),
            assistantChangesService: TodoAssistantChangesRepository(
                api: api, tokens: tokens, userID: userID, organisationID: organisationID,
                workspaceID: workspaceID, operationJournal: operationJournal
            ),
            conversationLaunchService: TodoConversationLaunchRepository(
                api: api, tokens: tokens, userID: userID, organisationID: organisationID,
                workspaceID: workspaceID, operationJournal: operationJournal,
                draftStore: composeRepository
            )
        )
    }

    private static func liveWork(
        api: APIClient,
        tokens: any AccessTokenProviding,
        userID: String,
        organisationID: String,
        workspaceID: String,
        operationJournal: OperationJournal,
        composeRepository: LiveConversationComposeRepository,
        results: any ConversationResultServing
    ) -> WorkModel {
        WorkModel(
            repository: LiveConversationRepository(
                api: api, tokens: tokens, organisationId: organisationID, workspaceID: workspaceID
            ),
            composeRepository: composeRepository,
            deletionJournal: ConversationDeletionJournal(
                journal: operationJournal, userID: userID, organisationID: organisationID, workspaceID: workspaceID
            ),
            renameJournal: ConversationRenameJournal(
                journal: operationJournal, userID: userID, organisationID: organisationID, workspaceID: workspaceID
            ),
            creationJournal: ConversationCreationJournal(
                journal: operationJournal, userID: userID, organisationID: organisationID, workspaceID: workspaceID
            ),
            resultRepository: results
        )
    }

    #if DEBUG
    static var fixture: OfficeFeatureModels {
        OfficeFeatureModels(
            today: TodayModel(repository: FixtureTodayRepository()),
            work: WorkModel(
                repository: FixtureConversationRepository(),
                composeRepository: FixtureConversationComposeRepository(),
                creationJournal: fixtureCreationJournal
            ),
            properties: PropertiesModel(repository: FixturePropertyRepository()),
            people: PeopleModel(repository: FixturePeopleRepository()),
            files: FilesModel(repository: FixtureFileRepository()),
            calendar: nil,
            todo: nil,
            email: nil,
            liveVoice: nil
        )
    }

    private static var fixtureCreationJournal: ConversationCreationJournal? {
        let directory = FileManager.default.temporaryDirectory.appending(path: "fixture-\(UUID())")
        guard let journal = try? OperationJournal(directory: directory) else { return nil }
        return ConversationCreationJournal(
            journal: journal, userID: "fixture-user", organisationID: "fixture-organisation",
            workspaceID: String(repeating: "a", count: 32)
        )
    }
    #endif
}

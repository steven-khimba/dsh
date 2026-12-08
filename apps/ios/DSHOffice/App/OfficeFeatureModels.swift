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
    let valuationActivities: ValuationLiveActivities?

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
                organisationId: organisationId,
                workspaceId: workspaceId,
                baseURL: baseURL,
                inspectionPhotoStore: InspectionPhotoStore(
                    userId: userId, organisationId: organisationId, workspaceId: workspaceId
                )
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
            ),
            valuationActivities: ValuationLiveActivities(
                scope: .init(userID: userId, organisationID: organisationId, workspaceID: workspaceId),
                repository: ValuationActivityRepository(api: api, tokens: tokens)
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
    static func fixture(streamingChat: Bool = false) -> OfficeFeatureModels {
        let journal = fixtureOperationJournal
        let workspaceID = String(repeating: "a", count: 32)
        return OfficeFeatureModels(
            today: TodayModel(repository: FixtureTodayRepository()),
            work: WorkModel(
                repository: FixtureConversationRepository(streamingChat: streamingChat),
                composeRepository: FixtureConversationComposeRepository(),
                deletionJournal: journal.map {
                    ConversationDeletionJournal(
                        journal: $0, userID: "fixture-user", organisationID: "fixture-organisation",
                        workspaceID: workspaceID
                    )
                },
                renameJournal: journal.map {
                    ConversationRenameJournal(
                        journal: $0, userID: "fixture-user", organisationID: "fixture-organisation",
                        workspaceID: workspaceID
                    )
                },
                creationJournal: journal.map {
                    ConversationCreationJournal(
                        journal: $0, userID: "fixture-user", organisationID: "fixture-organisation",
                        workspaceID: workspaceID
                    )
                }
            ),
            properties: PropertiesModel(repository: FixturePropertyRepository()),
            people: PeopleModel(repository: FixturePeopleRepository()),
            files: FilesModel(repository: FixtureFileRepository()),
            calendar: CalendarModel(service: FixtureCalendarRepository()),
            todo: TodoModel(service: FixtureTodoRepository()),
            email: SharedEmailModel(service: FixtureSharedEmailRepository()),
            liveVoice: nil,
            valuationActivities: nil
        )
    }

    private static var fixtureOperationJournal: OperationJournal? {
        let directory = FileManager.default.temporaryDirectory.appending(path: "fixture-\(UUID())")
        return try? OperationJournal(directory: directory, keyStore: FixtureJournalKeyStore())
    }
    #endif
}

#if DEBUG
private struct FixtureJournalKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data {
        Data((0..<32).map { _ in UInt8.random(in: .min ... .max) })
    }
}
#endif

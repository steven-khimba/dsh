@testable import DSHOffice
import Foundation
import XCTest

@MainActor
final class AccountCompositionTests: XCTestCase {
    func testConfigurationAcceptsOnlyCanonicalInvitationURLs() throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let token = String(repeating: "a", count: 43)

        XCTAssertEqual(
            try configuration
                .invitationToken(from: XCTUnwrap(URL(string: "https://reagent.khimba.ai/account?invite=\(token)"))),
            token
        )
        XCTAssertNil(try configuration.invitationToken(
            from: XCTUnwrap(URL(string: "https://lookalike.example/account?invite=\(token)"))
        ))
        XCTAssertNil(try configuration.invitationToken(
            from: XCTUnwrap(URL(string: "https://reagent.khimba.ai/account?invite=\(token)&next=elsewhere"))
        ))
        let nonASCII = String(repeating: "a", count: 41) + "é"
        XCTAssertEqual(nonASCII.utf8.count, 43)
        XCTAssertNil(try configuration.invitationToken(
            from: XCTUnwrap(URL(string: "https://reagent.khimba.ai/account?invite=\(nonASCII)"))
        ))
        XCTAssertThrowsError(try AppConfiguration(origin: "https://reagent.khimba.ai/api"))
        XCTAssertThrowsError(try AppConfiguration(origin: "https://reagent.khimba.ai:8443"))
    }

    func testBootstrapBuildsAnImmutableWorkspaceScopeAndAppliesTheme() async throws {
        let store = AccountMemorySessionStore(session: session)
        let transport = AccountTransport(initialOrganisation: "org-a")
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai")), transport: transport)
        let authentication = try AuthenticationClient(
            api: api,
            store: store,
            authorizer: AccountGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) }
        )
        let model = try AppModel(
            configuration: AppConfiguration(origin: "https://reagent.khimba.ai"),
            api: api,
            authentication: authentication,
            operationJournal: operationJournal(),
            documentStore: documentStore(),
            draftStore: draftStore()
        )

        await model.bootstrap()

        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.appearance, .dark)
        XCTAssertEqual(model.workspaceScope, WorkspaceScope(
            userId: "user-one",
            organisationId: "org-a",
            workspaceId: "workspace-org-a",
            deviceId: currentDeviceID,
            generation: 1
        ))
        XCTAssertNotNil(model.featureModels)
    }

    func testSignOutFencesALateOrganisationSelection() async throws {
        let store = AccountMemorySessionStore(session: session)
        let transport = AccountTransport(initialOrganisation: "org-a", gateSelection: true)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai")), transport: transport)
        let authentication = try AuthenticationClient(
            api: api,
            store: store,
            authorizer: AccountGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) }
        )
        let drafts = try draftStore()
        let model = try AppModel(
            configuration: AppConfiguration(origin: "https://reagent.khimba.ai"),
            api: api,
            authentication: authentication,
            operationJournal: operationJournal(),
            documentStore: documentStore(),
            draftStore: drafts
        )
        await model.bootstrap()
        let draftScope = DraftScope(
            userID: "user-one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            kind: "conversation",
            resourceID: "conversation-one"
        )
        try await drafts.save(
            scope: draftScope,
            baseRevision: "revision-one",
            authoredContent: Data("unsent".utf8)
        )

        let selection = Task { await model.selectOrganisation("org-b") }
        await transport.waitUntilSelectionStarted()
        await model.signOut()
        await transport.completeSelection()
        await selection.value

        XCTAssertEqual(model.phase, .signedOut)
        XCTAssertNil(model.profile)
        XCTAssertNil(model.workspaceScope)
        XCTAssertNil(model.featureModels)
        XCTAssertNil(try store.load())
        let restoration = try await drafts.restore(
            scope: draftScope,
            currentRevision: "revision-one",
            isAuthorized: { true }
        )
        XCTAssertEqual(restoration, .unavailable)
    }

    func testColdLaunchUnauthorizedPurgesAllLocalDrafts() async throws {
        let store = AccountMemorySessionStore(session: session)
        let transport = AccountTransport(initialOrganisation: "org-a", failProfileUnauthorized: true)
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai")), transport: transport)
        let authentication = try AuthenticationClient(
            api: api, store: store, authorizer: AccountGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) })
        let drafts = try draftStore()
        let model = try AppModel(configuration: AppConfiguration(origin: "https://reagent.khimba.ai"),
            api: api, authentication: authentication, operationJournal: operationJournal(),
            documentStore: documentStore(), draftStore: drafts)
        // A previous user's draft exists, but cold launch has loaded no
        // profile, so cleanup cannot be scoped to that user.
        let draftScope = DraftScope(userID: "user-one", organisationID: "org-a",
            workspaceID: "workspace-org-a", kind: "conversation", resourceID: "conversation-one")
        try await drafts.save(scope: draftScope, baseRevision: "revision-one", authoredContent: Data("unsent".utf8))

        await model.bootstrap()

        XCTAssertEqual(model.phase, .signedOut)
        XCTAssertNil(model.profile)
        XCTAssertNil(try store.load())
        XCTAssertEqual(model.errorMessage, "Your secure session ended. Sign in again to continue.")
        let restoration = try await drafts.restore(
            scope: draftScope, currentRevision: "revision-one", isAuthorized: { true })
        XCTAssertEqual(restoration, .unavailable)
    }

    func testAccountSettingsUseUnscopedEndpoints() async throws {
        let store = AccountMemorySessionStore(session: session)
        let transport = AccountTransport(initialOrganisation: "org-a")
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai")), transport: transport)
        let authentication = try AuthenticationClient(
            api: api,
            store: store,
            authorizer: AccountGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://reagent.khimba.ai/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) }
        )
        let model = try AppModel(
            configuration: AppConfiguration(origin: "https://reagent.khimba.ai"),
            api: api,
            authentication: authentication,
            operationJournal: operationJournal(),
            documentStore: documentStore(),
            draftStore: draftStore()
        )
        await model.bootstrap()

        await model.saveAppearance(.light)
        let devices = try await model.deviceSessions()
        let other = try XCTUnwrap(devices.first(where: { !$0.current }))
        try await model.revokeDevice(other)

        XCTAssertEqual(model.appearance, .light)
        XCTAssertEqual(devices.first(where: \.current)?.id, currentDeviceID)
        let requests = await transport.accountSettingRequests()
        XCTAssertEqual(requests.map(\.path), [
            "/api/mobile/v1/preferences/theme",
            "/api/mobile/v1/devices",
            "/api/mobile/v1/devices/\(otherDeviceID)",
        ])
        XCTAssertTrue(requests.allSatisfy { $0.organisation == nil })
    }

    private var session: NativeSession {
        NativeSession(
            accessToken: "access",
            refreshToken: "refresh",
            accessExpiresAt: 2000,
            refreshExpiresAt: 9000,
            deviceId: currentDeviceID,
            pendingRefreshRequestId: nil
        )
    }

    private func accountModel(
        configuration: AppConfiguration,
        initialOrganisation: String? = "org-a",
        failFirstProfile: Bool = false,
        sessionStore: AccountMemorySessionStore? = nil
    ) throws -> AppModel {
        let store = sessionStore ?? AccountMemorySessionStore(session: session)
        let transport = AccountTransport(initialOrganisation: initialOrganisation, failFirstProfile: failFirstProfile)
        let api = APIClient(baseURL: configuration.apiOrigin, transport: transport)
        let authentication = AuthenticationClient(
            api: api,
            store: store,
            authorizer: AccountGoogleAuthorizer(),
            callbackURL: configuration.callbackURL,
            now: { Date(timeIntervalSince1970: 500) }
        )
        return try AppModel(
            configuration: configuration,
            api: api,
            authentication: authentication,
            operationJournal: operationJournal(),
            documentStore: documentStore(),
            draftStore: draftStore()
        )
    }

    private func operationJournal() throws -> OperationJournal {
        try OperationJournal(
            directory: FileManager.default.temporaryDirectory
                .appending(path: UUID().uuidString, directoryHint: .isDirectory),
            keyStore: AccountMemoryKeyStore()
        )
    }

    private func documentStore() throws -> ProtectedDocumentStore {
        try ProtectedDocumentStore(
            root: FileManager.default.temporaryDirectory
                .appending(path: UUID().uuidString, directoryHint: .isDirectory)
        )
    }

    private func draftStore() throws -> PrivateDraftStore {
        try PrivateDraftStore(
            directory: FileManager.default.temporaryDirectory
                .appending(path: UUID().uuidString, directoryHint: .isDirectory),
            keyStore: AccountMemoryKeyStore()
        )
    }
}

extension AccountCompositionTests {
    func testColdValuationLinkWaitsForAuthenticationAndExactWorkspace() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let store = AccountMemorySessionStore(session: nil)
        let model = try accountModel(configuration: configuration, sessionStore: store)
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one", organisationID: "org-a",
            workspaceID: "workspace-org-a", origin: configuration.apiOrigin
        ))
        model.acceptIncomingURL(route)
        await model.bootstrap()
        XCTAssertEqual(model.phase, .signedOut)
        XCTAssertNil(model.navigationRequest)

        try store.save(session)
        await model.retry()

        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.navigationRequest?.scopedRoute.route, .conversation(id: "conversation-one"))
    }

    func testConfigurationAcceptsOnlyCanonicalScopedConversationRoutes() throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "ios-conversation_one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            origin: configuration.apiOrigin
        ))

        XCTAssertEqual(configuration.route(from: route), ScopedAppRoute(
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            route: .conversation(id: "ios-conversation_one")
        ))
        XCTAssertNil(configuration.route(from: try XCTUnwrap(URL(
            string: "https://lookalike.example/ios/open/organisations/org-a/workspaces/workspace-org-a/"
                + "conversations/ios-conversation_one"
        ))))
        XCTAssertNil(AppRouteURL.conversation(
            conversationID: "conversation/one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            origin: configuration.apiOrigin
        ))
    }

    func testColdLaunchRouteOpensOnlyInItsAuthorisedWorkspace() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let model = try accountModel(configuration: configuration)
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            origin: configuration.apiOrigin
        ))

        model.acceptIncomingURL(route)
        await model.bootstrap()

        XCTAssertEqual(model.navigationRequest?.scopedRoute.route, .conversation(id: "conversation-one"))
        XCTAssertEqual(model.selectedDestination, .work)
    }

    func testColdLaunchRouteFailsClosedForAnotherWorkspace() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let model = try accountModel(configuration: configuration)
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one",
            organisationID: "org-a",
            workspaceID: "workspace-org-b",
            origin: configuration.apiOrigin
        ))

        model.acceptIncomingURL(route)
        await model.bootstrap()

        XCTAssertNil(model.navigationRequest)
    }

    func testValuationLinkSurvivesTemporaryProfileFailureAndRetry() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let model = try accountModel(configuration: configuration, failFirstProfile: true)
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one", organisationID: "org-a",
            workspaceID: "workspace-org-a", origin: configuration.apiOrigin
        ))
        await model.bootstrap()
        XCTAssertEqual(model.phase, .unavailable)

        model.acceptIncomingURL(route)
        XCTAssertNil(model.navigationRequest)
        await model.retry()

        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.navigationRequest?.scopedRoute.route, .conversation(id: "conversation-one"))
    }

    func testColdLaunchRouteSurvivesInitialMatchingOrganisationSelection() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let model = try accountModel(configuration: configuration, initialOrganisation: nil)
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            origin: configuration.apiOrigin
        ))

        model.acceptIncomingURL(route)
        await model.bootstrap()
        XCTAssertEqual(model.phase, .selectingOrganisation)

        await model.selectOrganisation("org-a")

        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.navigationRequest?.scopedRoute, ScopedAppRoute(
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            route: .conversation(id: "conversation-one")
        ))
    }

    func testRouteOpenedAtOrganisationPickerRequiresMatchingSelection() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let model = try accountModel(configuration: configuration, initialOrganisation: nil)
        let route = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            origin: configuration.apiOrigin
        ))

        await model.bootstrap()
        model.acceptIncomingURL(route)
        await model.selectOrganisation("org-b")

        XCTAssertEqual(model.phase, .ready)
        XCTAssertNil(model.navigationRequest)
        XCTAssertEqual(model.workspaceScope?.organisationId, "org-b")
    }

    func testMismatchedReadyRouteDoesNotErasePendingValidRequest() async throws {
        let configuration = try AppConfiguration(origin: "https://reagent.khimba.ai")
        let model = try accountModel(configuration: configuration)
        await model.bootstrap()
        let valid = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-one",
            organisationID: "org-a",
            workspaceID: "workspace-org-a",
            origin: configuration.apiOrigin
        ))
        let mismatched = try XCTUnwrap(AppRouteURL.conversation(
            conversationID: "conversation-two",
            organisationID: "org-b",
            workspaceID: "workspace-org-b",
            origin: configuration.apiOrigin
        ))

        model.acceptIncomingURL(valid)
        let acceptedRequest = model.navigationRequest
        model.acceptIncomingURL(mismatched)

        XCTAssertEqual(model.navigationRequest, acceptedRequest)
    }
}

private let currentDeviceID = "00000000-0000-4000-8000-000000000001"
private let otherDeviceID = "00000000-0000-4000-8000-000000000002"

private struct AccountMemoryKeyStore: ProtectedKeyStoring {
    func loadOrCreateKey() throws -> Data {
        Data(repeating: 7, count: 32)
    }
}

private final class AccountMemorySessionStore: NativeSessionStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var session: NativeSession?

    init(session: NativeSession?) {
        self.session = session
    }

    func load() throws -> NativeSession? {
        lock.withLock { session }
    }

    func save(_ session: NativeSession) throws {
        lock.withLock { self.session = session }
    }

    func delete() throws {
        lock.withLock { session = nil }
    }
}

@MainActor
private final class AccountGoogleAuthorizer: GoogleAuthorizing {
    func authorize(url _: URL, callbackURL _: URL) async throws -> URL {
        throw AuthenticationError.invalidAuthorizationCallback
    }
}

private actor AccountTransport: HTTPTransport {
    private let initialOrganisation: String?
    private let gateSelection: Bool
    private var failFirstProfile: Bool
    private let failProfileUnauthorized: Bool
    private var selectionStarted = false
    private var selectionStartWaiter: CheckedContinuation<Void, Never>?
    private var selectionWaiter: CheckedContinuation<Void, Never>?
    private var settingRequests: [(path: String, organisation: String?)] = []

    init(initialOrganisation: String?, gateSelection: Bool = false, failFirstProfile: Bool = false,
         failProfileUnauthorized: Bool = false) {
        self.initialOrganisation = initialOrganisation
        self.gateSelection = gateSelection
        self.failFirstProfile = failFirstProfile
        self.failProfileUnauthorized = failProfileUnauthorized
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        switch (request.httpMethod, request.url?.path) {
        case ("GET", "/api/mobile/v1/profile"):
            if failProfileUnauthorized {
                let payload: [String: Any] = ["code": "session_expired", "message": "Session expired.",
                    "requestId": "request-one", "retryable": false]
                return try payloadResponse(request: request, status: 401, payload: payload)
            }
            if failFirstProfile {
                failFirstProfile = false
                throw URLError(.notConnectedToInternet)
            }
            return try response(request: request, organisationId: initialOrganisation)
        case ("POST", "/api/mobile/v1/organisation"):
            let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: String]
            let selected = body?["organisationId"] ?? ""
            selectionStarted = true
            selectionStartWaiter?.resume()
            selectionStartWaiter = nil
            if gateSelection {
                await withCheckedContinuation { selectionWaiter = $0 }
            }
            return try response(request: request, organisationId: selected)
        case ("POST", "/api/mobile/v1/preferences/theme"):
            settingRequests.append((
                request.url?.path ?? "",
                request.value(forHTTPHeaderField: "X-Office-Organisation")
            ))
            let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: String]
            let appearance = body?["appearance"] ?? "system"
            return try payloadResponse(request: request, status: 200, payload: ["theme": ["appearance": appearance]])
        case ("GET", "/api/mobile/v1/devices"):
            settingRequests.append((
                request.url?.path ?? "",
                request.value(forHTTPHeaderField: "X-Office-Organisation")
            ))
            return try payloadResponse(request: request, status: 200, payload: ["devices": [
                ["id": currentDeviceID, "createdAt": 100, "lastUsedAt": 300, "current": true],
                ["id": otherDeviceID, "createdAt": 50, "lastUsedAt": 200, "current": false],
            ]])
        case ("DELETE", "/api/mobile/v1/devices/\(otherDeviceID)"):
            settingRequests.append((
                request.url?.path ?? "",
                request.value(forHTTPHeaderField: "X-Office-Organisation")
            ))
            return try payloadResponse(request: request, status: 204, payload: [:])
        case ("DELETE", "/api/mobile/v1/devices/current"):
            return try payloadResponse(request: request, status: 204, payload: [:])
        default:
            throw APIClientError.http(status: 404)
        }
    }

    func waitUntilSelectionStarted() async {
        if selectionStarted { return }
        await withCheckedContinuation { selectionStartWaiter = $0 }
    }

    func completeSelection() {
        selectionWaiter?.resume()
        selectionWaiter = nil
    }

    func accountSettingRequests() -> [(path: String, organisation: String?)] { settingRequests }

    private func response(request: URLRequest, organisationId: String?) throws -> (Data, HTTPURLResponse) {
        var payload: [String: Any] = [
            "authenticated": true, "user": ["id": "user-one", "email": "agent@example.com", "name": "Agent"],
            "organisations": [["id": "org-a", "name": "Agency A", "role": "owner"],
                ["id": "org-b", "name": "Agency B", "role": "member"]],
            "agencyExperience": true, "crmScope": "full", "crmPeopleEnabled": true,
            "estateAgents": ["enabled": true, "voiceEnabled": true], "theme": ["appearance": "dark"],
            "deviceId": currentDeviceID,
        ]
        if let organisationId {
            payload["organisationId"] = organisationId
            payload["workspaceId"] = "workspace-\(organisationId)"
        }
        let url = try XCTUnwrap(request.url)
        let headers: [String: String] = request.httpMethod == "POST" && organisationId != nil
            ? ["X-Office-Organisation": organisationId ?? ""] : [:]
        let response = try XCTUnwrap(
            HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/2", headerFields: headers))
        return try (JSONSerialization.data(withJSONObject: payload), response)
    }

    private func payloadResponse(
        request: URLRequest, status: Int, payload: [String: Any]
    ) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(
            HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/2", headerFields: [:]))
        return try (JSONSerialization.data(withJSONObject: payload), response)
    }
}

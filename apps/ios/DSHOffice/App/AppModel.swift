import AuthenticationServices
import Foundation
import Observation

@MainActor
@Observable
final class AppModel {
  private(set) var phase: AppPhase
  private(set) var capabilities: OfficeCapabilities
  private(set) var profile: NativeOfficeProfile?
  private(set) var featureModels: OfficeFeatureModels?
  private(set) var workspaceScope: WorkspaceScope?
  private(set) var errorMessage: String?
  private(set) var pendingInvitation: String?
  private(set) var navigationRequest: AppNavigationRequest?
  private(set) var isSavingAppearance = false
  private(set) var isSwitchingOrganisation = false
  var selectedDestination: PrimaryDestination

  @ObservationIgnored private let configuration: AppConfiguration?
  @ObservationIgnored private let api: APIClient?
  @ObservationIgnored private let authentication: AuthenticationClient?
  @ObservationIgnored private let account: AccountRepository?
  @ObservationIgnored private let operationJournal: OperationJournal?
  @ObservationIgnored private let documentStore: ProtectedDocumentStore?
  @ObservationIgnored private let draftStore: PrivateDraftStore?
  @ObservationIgnored private var operationGeneration = 0
  @ObservationIgnored private var appearanceGeneration = 0
  @ObservationIgnored private var didBootstrap = false
  @ObservationIgnored private var pendingLaunchRoute: ScopedAppRoute?

  init(
    configuration: AppConfiguration,
    api: APIClient,
    authentication: AuthenticationClient,
    operationJournal: OperationJournal,
    documentStore: ProtectedDocumentStore,
    draftStore: PrivateDraftStore
  ) {
    self.configuration = configuration
    self.api = api
    self.authentication = authentication
    account = AccountRepository(api: api, authentication: authentication)
    self.operationJournal = operationJournal
    self.documentStore = documentStore
    self.draftStore = draftStore
    phase = .launching
    capabilities = .generalWorkspace
    selectedDestination = .work
  }

  init(configurationError _: Error) {
    configuration = nil
    api = nil
    authentication = nil
    account = nil
    operationJournal = nil
    documentStore = nil
    draftStore = nil
    phase = .unavailable
    capabilities = .generalWorkspace
    selectedDestination = .work
    errorMessage = "This build is missing its secure Reagent service configuration."
  }

  init(capabilities: OfficeCapabilities, featureModels: OfficeFeatureModels? = nil) {
    configuration = nil
    api = nil
    authentication = nil
    account = nil
    operationJournal = nil
    documentStore = nil
    draftStore = nil
    phase = .ready
    self.capabilities = capabilities
    self.featureModels = featureModels
    selectedDestination = capabilities.primaryDestinations.first ?? .work
    didBootstrap = true
  }

  #if REAGENT_DEMO
  static func localDemo() -> AppModel {
    let model = AppModel(capabilities: .generalWorkspace)
    model.phase = .signedOut
    return model
  }
  #endif

  var isDemo: Bool {
    #if REAGENT_DEMO
    true
    #else
    false
    #endif
  }

  var appearance: AppearancePreference {
    profile?.theme?.appearance ?? .system
  }

  var activeOrganisationName: String? {
    guard let organisationId = profile?.organisationId else { return nil }
    return profile?.organisations.first(where: { $0.id == organisationId })?.name
  }

  var canAttemptAccountActions: Bool { authentication != nil }

  func bootstrap(force: Bool = false) async {
    guard !didBootstrap || force else { return }
    didBootstrap = true
    guard let authentication, let account else { return }
    guard let generation = await beginWorkspaceOperation(launchRouteRetention: .awaitingAuthentication) else { return }
    do {
      guard try await authentication.restoredSession() != nil else {
        guard operationGeneration == generation else { return }
        transitionToSignedOut(keepingLaunchRoute: true)
        return
      }
      let profile = try await account.profile()
      guard operationGeneration == generation else { return }
      apply(profile: profile, generation: generation)
    } catch {
      guard operationGeneration == generation else { return }
      await handleBootstrapFailure(error, authentication: authentication)
    }
  }

  func signInWithGoogle() async {
    guard let authentication, let account else { return }
    guard let generation = await beginWorkspaceOperation(launchRouteRetention: .awaitingAuthentication) else { return }
    do {
      _ = try await authentication.signIn(invite: pendingInvitation)
      let profile = try await account.profile()
      guard operationGeneration == generation else { return }
      pendingInvitation = nil
      apply(profile: profile, generation: generation)
    } catch {
      guard operationGeneration == generation else { return }
      transitionToSignedOut(message: message(for: error), keepingLaunchRoute: true)
    }
  }

  func signIn() async {
    #if REAGENT_DEMO
    guard phase == .signedOut else { return }
    let agency = OfficeOrganisation(id: "demo-coonan", name: "Coonan Property", role: .member)
    let demoProfile = NativeOfficeProfile(
      authenticated: false,
      user: OfficeUser(id: "demo-steven", email: "stevenkearney@gmail.com", name: "Steven Kearney"),
      organisationId: agency.id, organisations: [agency], agencyExperience: true,
      crmScope: .full, crmPeopleEnabled: true, estateAgents: nil, theme: nil,
      workspaceId: nil, deviceId: "local-demo"
    )
    profile = demoProfile
    capabilities = demoProfile.capabilities
    featureModels = .fixture
    selectedDestination = .today
    phase = .ready
    #else
    await signInWithGoogle()
    #endif
  }

  func selectOrganisation(_ organisationId: String) async {
    guard let account,
          profile?.organisations.contains(where: { $0.id == organisationId }) == true else { return }
    let explicitlyChangingOrganisation = workspaceScope.map { $0.organisationId != organisationId } ?? false
    guard let generation = await beginWorkspaceOperation(
      launchRouteRetention: .selectingOrganisation(organisationId),
      explicitOrganisationSwitch: explicitlyChangingOrganisation
    ) else { return }
    do {
      let selected = try await account.selectOrganisation(organisationId)
      guard operationGeneration == generation else { return }
      apply(profile: selected, generation: generation)
    } catch {
      guard operationGeneration == generation else { return }
      do {
        let authoritative = try await account.profile()
        guard operationGeneration == generation else { return }
        apply(profile: authoritative, generation: generation)
        errorMessage = "The agency selection was reconciled after an interrupted response."
      } catch {
        guard operationGeneration == generation else { return }
        phase = .unavailable
        isSwitchingOrganisation = false
        errorMessage = message(for: error)
      }
    }
  }

  func signOut() async {
    #if REAGENT_DEMO
    transitionToSignedOut()
    #else
    guard let authentication else { return }
    let userID = profile?.user.id
    guard let generation = await beginWorkspaceOperation() else { return }
    transitionToSignedOut()
    var cleanupMessage: String?
    do {
      try await authentication.logout()
    } catch {
      guard operationGeneration == generation else { return }
      cleanupMessage = "Signed out on this iPhone. Server revocation could not be confirmed."
    }
    if let purgeMessage = await purgeLocalData(userID: userID, generation: generation) {
      cleanupMessage = purgeMessage
    }
    guard operationGeneration == generation else { return }
    errorMessage = cleanupMessage
    #endif
  }

  func saveAppearance(_ appearance: AppearancePreference) async {
    guard phase == .ready, let account, let currentProfile = profile else { return }
    let generation = operationGeneration
    appearanceGeneration += 1
    let appearanceOperation = appearanceGeneration
    isSavingAppearance = true
    defer {
      if operationGeneration == generation, appearanceGeneration == appearanceOperation {
        isSavingAppearance = false
      }
    }
    do {
      let theme = try await account.saveAppearance(appearance)
      guard operationGeneration == generation,
            appearanceGeneration == appearanceOperation,
            phase == .ready,
            profile?.user.id == currentProfile.user.id else { return }
      profile = currentProfile.replacingTheme(theme)
      errorMessage = nil
    } catch {
      guard operationGeneration == generation, appearanceGeneration == appearanceOperation else { return }
      errorMessage = message(for: error)
    }
  }

  func deviceSessions() async throws -> [NativeDeviceSession] {
    guard phase == .ready, let account, let currentProfile = profile else {
      throw AuthenticationError.signedOut
    }
    let generation = operationGeneration
    let devices = try await account.devices()
    guard operationGeneration == generation,
          phase == .ready,
          profile?.user.id == currentProfile.user.id,
          devices.contains(where: { $0.current && $0.id == currentProfile.deviceId }) else {
      throw AuthenticationError.superseded
    }
    return devices
  }

  func revokeDevice(_ device: NativeDeviceSession) async throws {
    guard phase == .ready, let account, let currentProfile = profile else {
      throw AuthenticationError.signedOut
    }
    guard !device.current, device.id != currentProfile.deviceId else {
      throw APIClientError.invalidResponseBody
    }
    let generation = operationGeneration
    try await account.revokeDevice(id: device.id)
    guard operationGeneration == generation,
          phase == .ready,
          profile?.user.id == currentProfile.user.id else {
      throw AuthenticationError.superseded
    }
  }

  func retry() async {
    errorMessage = nil
    didBootstrap = false
    await bootstrap(force: true)
  }

  func acceptIncomingURL(_ url: URL) {
    guard let configuration else { return }
    if let token = configuration.invitationToken(from: url), phase == .signedOut || phase == .unavailable {
      pendingInvitation = token
      phase = .signedOut
      errorMessage = nil
      return
    }
    guard let route = configuration.route(from: url) else { return }
    switch phase {
    case .launching, .selectingOrganisation, .unavailable, .signedOut:
      pendingLaunchRoute = route
    case .ready:
      publishNavigationRequest(route)
    }
  }

  func consumeNavigationRequest(_ id: UUID) {
    guard navigationRequest?.id == id else { return }
    navigationRequest = nil
  }

  func apply(capabilities: OfficeCapabilities) {
    self.capabilities = capabilities
    preserveAvailableDestination()
  }
}

private extension AppModel {
  func handleBootstrapFailure(
    _ error: Error,
    authentication: AuthenticationClient
  ) async {
    guard sessionCannotContinue(error) else {
      phase = .unavailable
      errorMessage = message(for: error)
      return
    }
    let revokedUserID = profile?.user.id
    try? await authentication.clearLocalSession()
    if let revokedUserID, let operationJournal {
      try? await operationJournal.purge(userID: revokedUserID)
    }
    if let revokedUserID, let draftStore {
      try? await draftStore.purge(userID: revokedUserID)
    }
    transitionToSignedOut(message: "Your secure session ended. Sign in again to continue.", keepingLaunchRoute: true)
  }

  func purgeLocalData(userID: String?, generation: Int) async -> String? {
    var cleanupMessage: String?
    if let userID, let operationJournal {
      do {
        try await operationJournal.purge(userID: userID)
      } catch {
        guard operationGeneration == generation else { return nil }
        cleanupMessage = "Signed out, but some encrypted recovery records could not be removed."
      }
    }
    if let userID, let draftStore {
      do {
        try await draftStore.purge(userID: userID)
      } catch {
        guard operationGeneration == generation else { return nil }
        cleanupMessage = "Signed out, but some encrypted drafts could not be removed."
      }
    }
    return cleanupMessage
  }

  private enum LaunchRouteRetention {
    case discard, awaitingAuthentication, selectingOrganisation(String)
  }

  private func beginWorkspaceOperation(
    launchRouteRetention: LaunchRouteRetention = .discard,
    explicitOrganisationSwitch: Bool = false
  ) async -> Int? {
    operationGeneration += 1
    appearanceGeneration += 1
    let generation = operationGeneration
    isSavingAppearance = false
    errorMessage = nil
    isSwitchingOrganisation = explicitOrganisationSwitch
    phase = .launching
    let previousFeatures = featureModels
    await previousFeatures?.files?.leaveScope()
    guard operationGeneration == generation else { return nil }
    featureModels = nil
    workspaceScope = nil
    navigationRequest = nil
    switch launchRouteRetention {
    case .discard:
      pendingLaunchRoute = nil
    case .awaitingAuthentication:
      break
    case let .selectingOrganisation(organisationId):
      if pendingLaunchRoute?.organisationID != organisationId { pendingLaunchRoute = nil }
    }
    return generation
  }

  private func apply(profile: NativeOfficeProfile, generation: Int) {
    self.profile = profile
    capabilities = profile.capabilities
    preserveAvailableDestination()
    guard let organisationId = profile.organisationId else {
      featureModels = nil
      workspaceScope = nil
      phase = .selectingOrganisation
      isSwitchingOrganisation = false
      return
    }
    guard let workspaceId = profile.workspaceId,
          let api,
          let authentication,
          let operationJournal,
          let documentStore,
          let draftStore,
          let configuration else {
      phase = .unavailable
      isSwitchingOrganisation = false
      errorMessage = "The private workspace could not be resolved."
      return
    }
    workspaceScope = WorkspaceScope(
      userId: profile.user.id,
      organisationId: organisationId,
      workspaceId: workspaceId,
      deviceId: profile.deviceId,
      generation: generation
    )
    featureModels = OfficeFeatureModels.live(
      api: api,
      tokens: authentication,
      userId: profile.user.id,
      organisationId: organisationId,
      workspaceId: workspaceId,
      operationJournal: operationJournal,
      baseURL: configuration.apiOrigin,
      documentStore: documentStore,
      draftStore: draftStore
    )
    phase = .ready
    isSwitchingOrganisation = false
    if let pendingLaunchRoute {
      self.pendingLaunchRoute = nil
      publishNavigationRequest(pendingLaunchRoute)
    }
  }

  private func preserveAvailableDestination() {
    if !capabilities.primaryDestinations.contains(selectedDestination) {
      selectedDestination = capabilities.primaryDestinations.first ?? .work
    }
  }

  private func transitionToSignedOut(message: String? = nil, keepingLaunchRoute: Bool = false) {
    profile = nil
    featureModels = nil
    workspaceScope = nil
    navigationRequest = nil
    if !keepingLaunchRoute { pendingLaunchRoute = nil }
    capabilities = .generalWorkspace
    isSwitchingOrganisation = false
    selectedDestination = .work
    phase = .signedOut
    errorMessage = message
  }

  private func publishNavigationRequest(_ scopedRoute: ScopedAppRoute) {
    guard phase == .ready,
          let workspaceScope,
          workspaceScope.organisationId == scopedRoute.organisationID,
          workspaceScope.workspaceId == scopedRoute.workspaceID,
          capabilities.primaryDestinations.contains(scopedRoute.route.destination) else { return }
    featureModels?.liveVoice?.close()
    selectedDestination = scopedRoute.route.destination
    navigationRequest = AppNavigationRequest(scopedRoute: scopedRoute)
  }

  private func sessionCannotContinue(_ error: Error) -> Bool {
    if let authentication = error as? AuthenticationError {
      return authentication == .signedOut || authentication == .refreshExpired
    }
    if case APIClientError.server(let status, _) = error { return status == 401 }
    if case APIClientError.http(let status) = error { return status == 401 }
    return false
  }

  private func message(for error: Error) -> String {
    if let authorization = error as? ASWebAuthenticationSessionError, authorization.code == .canceledLogin {
      return "Sign-in was cancelled."
    }
    if case APIClientError.server(_, let envelope) = error { return envelope.message }
    if let authentication = error as? AuthenticationError {
      switch authentication {
      case .refreshExpired, .signedOut:
        return "Your secure session ended. Sign in again to continue."
      case .authorizationFailed:
        return "Sign-in could not be completed. Start again."
      case .stateMismatch, .invalidAuthorizationCallback, .superseded:
        return "The sign-in response could not be verified. Start again."
      }
    }
    return "Reagent could not complete that request. Check your connection and try again."
  }
}

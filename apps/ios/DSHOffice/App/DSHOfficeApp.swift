import SwiftUI

@main
@MainActor
struct DSHOfficeApp: App {
  @State private var model: AppModel

  init() {
    #if DEBUG
    let arguments = ProcessInfo.processInfo.arguments
    if arguments.contains("--agency-fixture") || arguments.contains("--workspace-fixture") {
      _model = State(initialValue: AppModel(
        capabilities: arguments.contains("--agency-fixture") ? .agencyFixture : .generalWorkspace,
        featureModels: .fixture(streamingChat: arguments.contains("--chat-stream-fixture"))
      ))
      return
    }
    #endif

    #if REAGENT_DEMO
    _model = State(initialValue: AppModel.localDemo())
    #else
    do {
      let configuration = try AppConfiguration.bundled()
      let api = APIClient(baseURL: configuration.apiOrigin)
      let applicationSupport = try FileManager.default.url(
        for: .applicationSupportDirectory,
        in: .userDomainMask,
        appropriateFor: nil,
        create: true
      )
      let operationJournal = try OperationJournal(
        directory: applicationSupport
          .appending(path: "Reagent", directoryHint: .isDirectory)
          .appending(path: "OperationJournal", directoryHint: .isDirectory)
      )
      let documentStore = try ProtectedDocumentStore(
        root: applicationSupport
          .appending(path: "Reagent", directoryHint: .isDirectory)
          .appending(path: "ProtectedDocuments", directoryHint: .isDirectory)
      )
      let draftStore = try PrivateDraftStore(
        directory: applicationSupport
          .appending(path: "Reagent", directoryHint: .isDirectory)
          .appending(path: "PrivateDrafts", directoryHint: .isDirectory)
      )
      let authentication = AuthenticationClient(
        api: api,
        store: KeychainNativeSessionStore(),
        authorizer: GoogleAuthorizationSession(),
        callbackURL: configuration.callbackURL
      )
      _model = State(initialValue: AppModel(
        configuration: configuration,
        api: api,
        authentication: authentication,
        operationJournal: operationJournal,
        documentStore: documentStore,
        draftStore: draftStore
      ))
    } catch {
      _model = State(initialValue: AppModel(configurationError: error))
    }
    #endif
  }

  var body: some Scene {
    WindowGroup {
      AccountRootView(model: model)
        .onOpenURL { model.acceptIncomingURL($0) }
    }
  }
}

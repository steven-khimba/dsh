import Foundation

protocol AccessTokenProviding: Sendable {
  func validAccessToken() async throws -> String
}

enum AuthenticationError: Error, Equatable, Sendable {
  case signedOut
  case refreshExpired
  case invalidAuthorizationCallback
  case authorizationFailed(String)
  case stateMismatch
  case superseded
}

actor AuthenticationClient: AccessTokenProviding {
  private let api: APIClient
  private let store: any NativeSessionStoring
  private let authorizer: any GoogleAuthorizing
  private let callbackURL: URL
  private let now: @Sendable () -> Date
  private let requestId: @Sendable () -> String
  private var lifecycleGeneration = 0
  private var refreshTask: Task<NativeSession, Error>?

  init(
    api: APIClient,
    store: any NativeSessionStoring,
    authorizer: any GoogleAuthorizing,
    callbackURL: URL,
    now: @escaping @Sendable () -> Date = Date.init,
    requestId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
  ) {
    self.api = api
    self.store = store
    self.authorizer = authorizer
    self.callbackURL = callbackURL
    self.now = now
    self.requestId = requestId
  }

  func restoredSession() throws -> NativeSession? {
    try store.load()
  }

  func clearLocalSession() throws {
    lifecycleGeneration += 1
    refreshTask?.cancel()
    refreshTask = nil
    try store.delete()
  }

  @discardableResult
  func signIn(invite: String? = nil) async throws -> NativeSession {
    lifecycleGeneration += 1
    let generation = lifecycleGeneration
    refreshTask?.cancel()
    refreshTask = nil
    let state = try PKCE.state()
    let verifier = try PKCE.verifier()
    let challenge = PKCE.challenge(for: verifier)
    let authorizationURL = try await api.googleAuthorizationURL(
      state: state,
      challenge: challenge,
      invite: invite
    )
    let callback = try await authorizer.authorize(url: authorizationURL, callbackURL: callbackURL)
    let code = try validateCallback(callback, expectedState: state)
    let response: NativeTokenResponse = try await api.post(
      path: "/auth/native/token",
      body: NativeTokenExchangeRequest(code: code, codeVerifier: verifier),
      authentication: .none,
      organisationId: nil
    )
    guard lifecycleGeneration == generation else { throw AuthenticationError.superseded }
    try store.save(response.session)
    return response.session
  }

  func validAccessToken() async throws -> String {
    guard let session = try store.load() else { throw AuthenticationError.signedOut }
    if session.hasUsableAccessToken(at: now()) { return session.accessToken }
    return try await refresh().accessToken
  }

  @discardableResult
  func refresh() async throws -> NativeSession {
    if let refreshTask { return try await refreshTask.value }
    guard var session = try store.load() else { throw AuthenticationError.signedOut }
    guard session.hasUsableRefreshToken(at: now()) else {
      throw AuthenticationError.refreshExpired
    }

    let refreshRequestId: String
    if let pending = session.pendingRefreshRequestId {
      refreshRequestId = pending
    } else {
      refreshRequestId = requestId().lowercased()
      session.pendingRefreshRequestId = refreshRequestId
      try store.save(session)
    }

    let generation = lifecycleGeneration
    let api = api
    let store = store
    // Persist inside the shared task so every deduped caller awaits the same
    // saved session, and fence against sign-out before anything is stored.
    let task = Task { [self] in
      let response: NativeTokenResponse = try await api.post(
        path: "/auth/native/refresh",
        body: NativeRefreshRequest(
          refreshToken: session.refreshToken,
          requestId: refreshRequestId
        ),
        authentication: .none,
        organisationId: nil
      )
      guard self.lifecycleGeneration == generation else { throw AuthenticationError.superseded }
      try store.save(response.session)
      return response.session
    }
    refreshTask = task
    do {
      let refreshed = try await task.value
      guard lifecycleGeneration == generation else { throw AuthenticationError.superseded }
      refreshTask = nil
      return refreshed
    } catch {
      if lifecycleGeneration == generation { refreshTask = nil }
      throw error
    }
  }

  func logout() async throws {
    lifecycleGeneration += 1
    refreshTask?.cancel()
    refreshTask = nil
    let session: NativeSession?
    do {
      session = try store.load()
    } catch {
      do {
        try store.delete()
      } catch let deletionError {
        throw deletionError
      }
      throw error
    }
    try store.delete()

    var remoteError: Error?
    do {
      if let session {
        try await api.delete(
          path: "/api/mobile/v1/devices/current",
          authentication: .bearer(session.accessToken),
          organisationId: nil
        )
      }
    } catch {
      remoteError = error
    }
    if let remoteError { throw remoteError }
  }

  private func validateCallback(_ callback: URL, expectedState: String) throws -> String {
    guard callback.scheme == callbackURL.scheme,
          callback.host == callbackURL.host,
          callback.port == callbackURL.port,
          callback.path == callbackURL.path,
          callback.user == nil,
          callback.password == nil,
          callback.fragment == nil,
          callbackURL.user == nil,
          callbackURL.password == nil,
          callbackURL.query == nil,
          callbackURL.fragment == nil,
          let components = URLComponents(url: callback, resolvingAgainstBaseURL: false) else {
      throw AuthenticationError.invalidAuthorizationCallback
    }
    var values: [String: String] = [:]
    for item in components.queryItems ?? [] {
      guard values[item.name] == nil else { throw AuthenticationError.invalidAuthorizationCallback }
      values[item.name] = item.value ?? ""
    }
    guard values["state"] == expectedState else { throw AuthenticationError.stateMismatch }
    let allowedKeys: Set<String> = values["error"] == nil
      ? ["state", "code"]
      : ["state", "error"]
    guard Set(values.keys) == allowedKeys else {
      throw AuthenticationError.invalidAuthorizationCallback
    }
    if let error = values["error"], error == "sign_in_failed" {
      throw AuthenticationError.authorizationFailed(error)
    } else if values["error"] != nil {
      throw AuthenticationError.invalidAuthorizationCallback
    }
    guard let code = values["code"], !code.isEmpty else {
      throw AuthenticationError.invalidAuthorizationCallback
    }
    return code
  }
}

private struct NativeTokenExchangeRequest: Encodable, Sendable {
  let code: String
  let codeVerifier: String
}

private struct NativeRefreshRequest: Encodable, Sendable {
  let refreshToken: String
  let requestId: String
}

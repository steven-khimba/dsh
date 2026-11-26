import AuthenticationServices
import Foundation

enum GoogleAuthorizationError: Error, Equatable, Sendable {
  case alreadyRunning
  case invalidCallbackURL
  case couldNotStart
}

@MainActor
final class GoogleAuthorizationSession: NSObject, GoogleAuthorizing {
  private var session: ASWebAuthenticationSession?
  private var presentationContext: AuthorizationPresentationContext?

  func authorize(url: URL, callbackURL: URL) async throws -> URL {
    guard session == nil else { throw GoogleAuthorizationError.alreadyRunning }
    guard callbackURL.scheme == "https",
          let host = callbackURL.host,
          !host.isEmpty else {
      throw GoogleAuthorizationError.invalidCallbackURL
    }

    let presentationContext = try AuthorizationPresentationContext.current()
    return try await withCheckedThrowingContinuation { continuation in
      let callback = ASWebAuthenticationSession.Callback.https(
        host: host,
        path: callbackURL.path
      )
      let session = ASWebAuthenticationSession(url: url, callback: callback) {
        [weak self] callback, error in
        self?.session = nil
        self?.presentationContext = nil
        if let error {
          continuation.resume(throwing: error)
        } else if let callback {
          continuation.resume(returning: callback)
        } else {
          continuation.resume(throwing: GoogleAuthorizationError.invalidCallbackURL)
        }
      }
      session.presentationContextProvider = presentationContext
      session.prefersEphemeralWebBrowserSession = false
      self.session = session
      self.presentationContext = presentationContext
      guard session.start() else {
        self.session = nil
        self.presentationContext = nil
        continuation.resume(throwing: GoogleAuthorizationError.couldNotStart)
        return
      }
    }
  }

}

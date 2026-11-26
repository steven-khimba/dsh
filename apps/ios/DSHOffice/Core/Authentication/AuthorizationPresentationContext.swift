import AuthenticationServices
import UIKit

@MainActor
final class AuthorizationPresentationContext: NSObject, ASWebAuthenticationPresentationContextProviding {
  enum PresentationError: Error {
    case noKeyWindow
  }

  private let window: UIWindow

  private init(window: UIWindow) {
    self.window = window
  }

  static func current() throws -> AuthorizationPresentationContext {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    guard let window = scenes.flatMap(\.windows).first(where: \.isKeyWindow) else {
      throw PresentationError.noKeyWindow
    }
    return AuthorizationPresentationContext(window: window)
  }

  func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
    window
  }
}

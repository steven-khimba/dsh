import Foundation

enum AppConfigurationError: Error, Equatable, Sendable {
  case invalidAPIOrigin
}

struct AppConfiguration: Equatable, Sendable {
  let apiOrigin: URL

  var callbackURL: URL {
    apiOrigin.appending(path: "ios/auth/callback")
  }

  var associatedDomainHost: String {
    apiOrigin.host ?? ""
  }

  static func bundled(bundle: Bundle = .main) throws -> AppConfiguration {
    let configured = bundle.object(forInfoDictionaryKey: "OfficeAPIOrigin") as? String
    return try AppConfiguration(origin: configured ?? "https://reagent.khimba.ai")
  }

  init(origin: String) throws {
    guard let url = URL(string: origin),
          url.scheme == "https",
          url.host != nil,
          url.user == nil,
          url.password == nil,
          url.port == nil,
          url.path.isEmpty || url.path == "/",
          url.query == nil,
          url.fragment == nil else {
      throw AppConfigurationError.invalidAPIOrigin
    }
    apiOrigin = url
  }

  func invitationToken(from url: URL) -> String? {
    guard url.scheme == apiOrigin.scheme,
          url.host == apiOrigin.host,
          url.port == apiOrigin.port,
          url.user == nil,
          url.password == nil,
          url.fragment == nil,
          ["/", "/account"].contains(url.path),
          let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
          components.queryItems?.count == 1,
          components.queryItems?.first?.name == "invite",
          let value = components.queryItems?.first?.value,
          value.utf8.count == 43,
          value.utf8.allSatisfy({ byte in
            (48...57).contains(byte)
              || (65...90).contains(byte)
              || (97...122).contains(byte)
              || byte == 45
              || byte == 95
          }) else {
      return nil
    }
    return value
  }

  func route(from url: URL) -> ScopedAppRoute? {
    AppRouteURL.parse(url, expectedOrigin: apiOrigin)
  }
}

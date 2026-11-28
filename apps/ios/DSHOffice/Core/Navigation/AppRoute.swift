import Foundation

enum AppRoute: Hashable, Sendable {
    case conversation(id: String)
}

struct ScopedAppRoute: Equatable, Sendable {
    let organisationID: String
    let workspaceID: String
    let route: AppRoute
}

struct AppNavigationRequest: Equatable, Identifiable, Sendable {
    let id: UUID
    let scopedRoute: ScopedAppRoute

    init(scopedRoute: ScopedAppRoute, id: UUID = UUID()) {
        self.id = id
        self.scopedRoute = scopedRoute
    }
}

enum AppRouteURL {
    private static let maximumIdentifierBytes = 128

    static func conversation(
        conversationID: String,
        organisationID: String,
        workspaceID: String,
        origin: URL
    ) -> URL? {
        guard validIdentifier(conversationID),
              validIdentifier(organisationID),
              validIdentifier(workspaceID),
              canonicalOrigin(origin) else { return nil }
        return origin
            .appending(path: "ios")
            .appending(path: "open")
            .appending(path: "organisations")
            .appending(path: organisationID)
            .appending(path: "workspaces")
            .appending(path: workspaceID)
            .appending(path: "conversations")
            .appending(path: conversationID)
    }

    static func parse(_ url: URL, expectedOrigin: URL) -> ScopedAppRoute? {
        guard canonicalOrigin(expectedOrigin),
              url.scheme == expectedOrigin.scheme,
              url.host == expectedOrigin.host,
              url.port == expectedOrigin.port,
              url.user == nil,
              url.password == nil,
              url.query == nil,
              url.fragment == nil else { return nil }
        let components = url.pathComponents
        guard components.count == 9,
              components[0] == "/",
              components[1] == "ios",
              components[2] == "open",
              components[3] == "organisations",
              components[5] == "workspaces",
              components[7] == "conversations",
              validIdentifier(components[4]),
              validIdentifier(components[6]),
              validIdentifier(components[8]) else { return nil }
        return ScopedAppRoute(
            organisationID: components[4],
            workspaceID: components[6],
            route: .conversation(id: components[8])
        )
    }

    private static func validIdentifier(_ value: String) -> Bool {
        let bytes = value.utf8
        return !bytes.isEmpty && bytes.count <= maximumIdentifierBytes && bytes.allSatisfy { byte in
            (48...57).contains(byte)
                || (65...90).contains(byte)
                || (97...122).contains(byte)
                || byte == 45
                || byte == 95
        }
    }

    private static func canonicalOrigin(_ url: URL) -> Bool {
        url.scheme == "https"
            && url.host != nil
            && url.user == nil
            && url.password == nil
            && url.port == nil
            && (url.path.isEmpty || url.path == "/")
            && url.query == nil
            && url.fragment == nil
    }
}

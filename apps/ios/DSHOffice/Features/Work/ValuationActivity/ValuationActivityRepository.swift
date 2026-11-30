import Foundation

struct ValuationActivityRepository: Sendable {
    let api: APIClient
    let tokens: any AccessTokenProviding

    func register(_ attributes: ValuationActivityAttributes, pushToken: Data) async throws {
        let token = try await tokens.validAccessToken()
        let body = Registration(
            expectedWorkspaceId: attributes.scope.workspaceID, activityId: attributes.id,
            pushToken: pushToken.map { String(format: "%02x", $0) }.joined()
        )
        let _: RegistrationResponse = try await api.sendJSON(
            pathSegments: path(for: attributes), method: .put,
            jsonBody: JSONEncoder().encode(body), authentication: .bearer(token),
            organisationId: attributes.scope.organisationID
        )
    }

    func remove(_ attributes: ValuationActivityAttributes) async throws {
        let token = try await tokens.validAccessToken()
        let body = Removal(expectedWorkspaceId: attributes.scope.workspaceID, activityId: attributes.id)
        try await api.sendJSON(
            pathSegments: path(for: attributes), method: .delete,
            jsonBody: JSONEncoder().encode(body), authentication: .bearer(token),
            organisationId: attributes.scope.organisationID
        )
    }

    private func path(for attributes: ValuationActivityAttributes) -> [String] {
        ["api", "mobile", "v1", "workspace", "valuations", attributes.conversationID, "live-activity"]
    }

    private struct Registration: Encodable {
        let expectedWorkspaceId: String
        let activityId: UUID
        let pushToken: String
    }

    private struct Removal: Encodable {
        let expectedWorkspaceId: String
        let activityId: UUID
    }

    private struct RegistrationResponse: Decodable, Sendable {
        let status: String
    }
}

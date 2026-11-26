import Foundation

enum AccountRepositoryError: Error, Equatable, Sendable {
  case unauthenticatedProfile
  case deviceMismatch
  case invalidOrganisationSelection
  case missingWorkspace
  case duplicateOrganisation
}

struct AccountRepository: Sendable {
  let api: APIClient
  let authentication: AuthenticationClient

  func profile() async throws -> NativeOfficeProfile {
    let token = try await authentication.validAccessToken()
    let profile: NativeOfficeProfile = try await api.get(
      path: "/api/mobile/v1/profile",
      authentication: .bearer(token),
      organisationId: nil
    )
    return try await validate(profile)
  }

  func selectOrganisation(_ organisationId: String) async throws -> NativeOfficeProfile {
    let token = try await authentication.validAccessToken()
    let profile: NativeOfficeProfile = try await api.post(
      path: "/api/mobile/v1/organisation",
      body: OrganisationSelectionRequest(organisationId: organisationId),
      authentication: .bearer(token),
      organisationId: nil,
      expectedResponseOrganisationId: organisationId
    )
    let validated = try await validate(profile)
    guard validated.organisationId == organisationId else {
      throw AccountRepositoryError.invalidOrganisationSelection
    }
    return validated
  }

  func saveAppearance(_ appearance: AppearancePreference) async throws -> OfficeThemePreference {
    let token = try await authentication.validAccessToken()
    let response: ThemePreferenceResponse = try await api.post(
      path: "/api/mobile/v1/preferences/theme",
      body: ThemePreferenceRequest(appearance: appearance),
      authentication: .bearer(token),
      organisationId: nil
    )
    guard response.theme.appearance == appearance else {
      throw APIClientError.invalidResponseBody
    }
    return response.theme
  }

  func devices() async throws -> [NativeDeviceSession] {
    let token = try await authentication.validAccessToken()
    let response: NativeDeviceList = try await api.get(
      path: "/api/mobile/v1/devices",
      authentication: .bearer(token),
      organisationId: nil
    )
    guard Set(response.devices.map(\.id)).count == response.devices.count,
          response.devices.filter(\.current).count == 1 else {
      throw APIClientError.invalidResponseBody
    }
    return response.devices
  }

  func revokeDevice(id: String) async throws {
    guard let canonicalID = UUID(uuidString: id)?.uuidString.lowercased(), canonicalID == id.lowercased() else {
      throw APIClientError.invalidResponseBody
    }
    let token = try await authentication.validAccessToken()
    try await api.delete(
      pathSegments: ["api", "mobile", "v1", "devices", canonicalID],
      authentication: .bearer(token),
      organisationId: nil
    )
  }

  private func validate(_ profile: NativeOfficeProfile) async throws -> NativeOfficeProfile {
    guard profile.authenticated else { throw AccountRepositoryError.unauthenticatedProfile }
    guard let session = try await authentication.restoredSession(),
          session.deviceId == profile.deviceId else {
      throw AccountRepositoryError.deviceMismatch
    }
    guard Set(profile.organisations.map(\.id)).count == profile.organisations.count else {
      throw AccountRepositoryError.duplicateOrganisation
    }
    if let organisationId = profile.organisationId {
      guard profile.organisations.contains(where: { $0.id == organisationId }) else {
        throw AccountRepositoryError.invalidOrganisationSelection
      }
      guard profile.workspaceId != nil else { throw AccountRepositoryError.missingWorkspace }
    } else if profile.workspaceId != nil {
      throw AccountRepositoryError.invalidOrganisationSelection
    }
    return profile
  }
}

private struct OrganisationSelectionRequest: Encodable, Sendable {
  let organisationId: String
}

private struct ThemePreferenceRequest: Encodable, Sendable {
  let appearance: AppearancePreference
}

private struct ThemePreferenceResponse: Decodable, Sendable {
  let theme: OfficeThemePreference
}

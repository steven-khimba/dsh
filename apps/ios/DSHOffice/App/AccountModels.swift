import Foundation
import SwiftUI

enum OfficeRole: String, Codable, Sendable {
  case owner
  case admin
  case member
}

enum CRMScope: String, Codable, Sendable {
  case full
  case catalogueDemo = "catalogue_demo"
}

enum AppearancePreference: String, Codable, CaseIterable, Sendable {
  case system
  case light
  case dark

  var colorScheme: ColorScheme? {
    switch self {
    case .system: nil
    case .light: .light
    case .dark: .dark
    }
  }
}

struct OfficeOrganisation: Codable, Identifiable, Equatable, Sendable {
  let id: String
  let name: String
  let role: OfficeRole
}

struct OfficeUser: Codable, Equatable, Sendable {
  let id: String
  let email: String
  let name: String?
}

struct EstateAccess: Codable, Equatable, Sendable {
  let enabled: Bool
  let voiceEnabled: Bool?
}

struct OfficeThemePreference: Codable, Equatable, Sendable {
  let appearance: AppearancePreference
}

struct NativeDeviceSession: Decodable, Identifiable, Equatable, Sendable {
  let id: String
  let createdAt: Int64
  let lastUsedAt: Int64
  let current: Bool
}

struct NativeDeviceList: Decodable, Equatable, Sendable {
  let devices: [NativeDeviceSession]
}

struct NativeOfficeProfile: Decodable, Equatable, Sendable {
  let authenticated: Bool
  let user: OfficeUser
  let organisationId: String?
  let organisations: [OfficeOrganisation]
  let agencyExperience: Bool?
  let crmScope: CRMScope?
  let crmPeopleEnabled: Bool?
  let estateAgents: EstateAccess?
  let theme: OfficeThemePreference?
  let workspaceId: String?
  let deviceId: String

  var capabilities: OfficeCapabilities {
    OfficeCapabilities(
      agencyExperience: agencyExperience == true,
      propertiesEnabled: crmScope != nil || estateAgents?.enabled == true,
      peopleEnabled: crmScope == .full || crmPeopleEnabled == true
    )
  }

  func replacingTheme(_ theme: OfficeThemePreference) -> NativeOfficeProfile {
    NativeOfficeProfile(
      authenticated: authenticated,
      user: user,
      organisationId: organisationId,
      organisations: organisations,
      agencyExperience: agencyExperience,
      crmScope: crmScope,
      crmPeopleEnabled: crmPeopleEnabled,
      estateAgents: estateAgents,
      theme: theme,
      workspaceId: workspaceId,
      deviceId: deviceId
    )
  }
}

struct WorkspaceScope: Equatable, Sendable {
  let userId: String
  let organisationId: String
  let workspaceId: String
  let deviceId: String
  let generation: Int
}

enum AppPhase: Equatable, Sendable {
  case launching
  case signedOut
  case selectingOrganisation
  case ready
  case unavailable
}

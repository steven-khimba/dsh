import Foundation

struct NativeSession: Codable, Equatable, Sendable {
  let accessToken: String
  let refreshToken: String
  let accessExpiresAt: Int64
  let refreshExpiresAt: Int64
  let deviceId: String
  var pendingRefreshRequestId: String?

  func hasUsableAccessToken(at date: Date, minimumLifetime: TimeInterval = 30) -> Bool {
    TimeInterval(accessExpiresAt) > date.timeIntervalSince1970 + minimumLifetime
  }

  func hasUsableRefreshToken(at date: Date, minimumLifetime: TimeInterval = 30) -> Bool {
    TimeInterval(refreshExpiresAt) > date.timeIntervalSince1970 + minimumLifetime
  }
}

struct NativeTokenResponse: Codable, Equatable, Sendable {
  let accessToken: String
  let refreshToken: String
  let accessExpiresAt: Int64
  let refreshExpiresAt: Int64
  let deviceId: String

  var session: NativeSession {
    NativeSession(
      accessToken: accessToken,
      refreshToken: refreshToken,
      accessExpiresAt: accessExpiresAt,
      refreshExpiresAt: refreshExpiresAt,
      deviceId: deviceId,
      pendingRefreshRequestId: nil
    )
  }
}

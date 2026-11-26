import CryptoKit
import Foundation
import Security

enum PKCEError: Error, Equatable, Sendable {
  case secureRandomFailure(OSStatus)
}

enum PKCE {
  static func verifier() throws -> String {
    try randomBase64URL(byteCount: 32)
  }

  static func state() throws -> String {
    try randomBase64URL(byteCount: 32)
  }

  static func challenge(for verifier: String) -> String {
    Data(SHA256.hash(data: Data(verifier.utf8))).base64URLEncodedString()
  }

  private static func randomBase64URL(byteCount: Int) throws -> String {
    var bytes = [UInt8](repeating: 0, count: byteCount)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else { throw PKCEError.secureRandomFailure(status) }
    return Data(bytes).base64URLEncodedString()
  }
}

private extension Data {
  func base64URLEncodedString() -> String {
    base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

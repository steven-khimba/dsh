import Foundation
import Security

protocol NativeSessionStoring: Sendable {
  func load() throws -> NativeSession?
  func save(_ session: NativeSession) throws
  func delete() throws
}

enum NativeSessionStoreError: Error, Equatable, Sendable {
  case invalidData
  case unexpectedStatus(OSStatus)
}

final class KeychainNativeSessionStore: NativeSessionStoring, @unchecked Sendable {
  private let service: String
  private let account: String

  init(
    service: String = Bundle.main.bundleIdentifier ?? "ie.reagent.office",
    account: String = "native-device-session"
  ) {
    self.service = service
    self.account = account
  }

  func load() throws -> NativeSession? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne

    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    switch status {
    case errSecSuccess:
      guard let data = item as? Data,
            let session = try? JSONDecoder().decode(NativeSession.self, from: data) else {
        throw NativeSessionStoreError.invalidData
      }
      return session
    case errSecItemNotFound:
      return nil
    default:
      throw NativeSessionStoreError.unexpectedStatus(status)
    }
  }

  func save(_ session: NativeSession) throws {
    let data = try JSONEncoder().encode(session)
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
    if updateStatus == errSecSuccess { return }
    guard updateStatus == errSecItemNotFound else {
      throw NativeSessionStoreError.unexpectedStatus(updateStatus)
    }

    var item = baseQuery
    attributes.forEach { item[$0.key] = $0.value }
    let addStatus = SecItemAdd(item as CFDictionary, nil)
    guard addStatus == errSecSuccess else {
      throw NativeSessionStoreError.unexpectedStatus(addStatus)
    }
  }

  func delete() throws {
    let status = SecItemDelete(baseQuery as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw NativeSessionStoreError.unexpectedStatus(status)
    }
  }

  private var baseQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
    ]
  }
}

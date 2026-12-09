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
  private let keychain: any KeychainItemOperating

  init(
    service: String = Bundle.main.bundleIdentifier ?? "ie.reagent.office",
    account: String = "native-device-session",
    keychain: any KeychainItemOperating = SystemKeychainItemOperating()
  ) {
    self.service = service
    self.account = account
    self.keychain = keychain
  }

  func load() throws -> NativeSession? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne

    let (status, item) = keychain.copyMatching(query)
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
    let updateStatus = keychain.update(baseQuery, attributes)
    if updateStatus == errSecSuccess { return }
    guard updateStatus == errSecItemNotFound else {
      throw NativeSessionStoreError.unexpectedStatus(updateStatus)
    }

    var item = baseQuery
    attributes.forEach { item[$0.key] = $0.value }
    let addStatus = keychain.add(item)
    if addStatus == errSecDuplicateItem {
      // A concurrent writer stored an item between update and add; update it
      // in place so this save still wins with the session just produced.
      let retryStatus = keychain.update(baseQuery, attributes)
      guard retryStatus == errSecSuccess else {
        throw NativeSessionStoreError.unexpectedStatus(retryStatus)
      }
      return
    }
    guard addStatus == errSecSuccess else {
      throw NativeSessionStoreError.unexpectedStatus(addStatus)
    }
  }

  func delete() throws {
    let status = keychain.delete(baseQuery)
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

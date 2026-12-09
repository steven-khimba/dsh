import Foundation
import Security

protocol ProtectedKeyStoring: Sendable {
  func loadOrCreateKey() throws -> Data
}

enum ProtectedKeyStoreError: Error, Equatable, Sendable {
  case invalidKey
  case randomGeneration(OSStatus)
  case unexpectedStatus(OSStatus)
}

final class KeychainProtectedKeyStore: ProtectedKeyStoring, @unchecked Sendable {
  private let service: String
  private let account: String
  private let keychain: any KeychainItemOperating

  init(
    service: String = Bundle.main.bundleIdentifier ?? "ie.reagent.office",
    account: String,
    keychain: any KeychainItemOperating = SystemKeychainItemOperating()
  ) {
    self.service = service
    self.account = account
    self.keychain = keychain
  }

  func loadOrCreateKey() throws -> Data {
    if let existing = try load() { return existing }

    var bytes = Data(count: 32)
    let randomStatus = bytes.withUnsafeMutableBytes { buffer in
      guard let baseAddress = buffer.baseAddress else { return errSecAllocate }
      return SecRandomCopyBytes(kSecRandomDefault, 32, baseAddress)
    }
    guard randomStatus == errSecSuccess else {
      throw ProtectedKeyStoreError.randomGeneration(randomStatus)
    }

    var item = baseQuery
    item[kSecValueData as String] = bytes
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let addStatus = keychain.add(item)
    if addStatus == errSecDuplicateItem, let winner = try load() { return winner }
    guard addStatus == errSecSuccess else {
      throw ProtectedKeyStoreError.unexpectedStatus(addStatus)
    }
    return bytes
  }

  private func load() throws -> Data? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    let (status, item) = keychain.copyMatching(query)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess else {
      throw ProtectedKeyStoreError.unexpectedStatus(status)
    }
    guard let key = item as? Data, key.count == 32 else {
      throw ProtectedKeyStoreError.invalidKey
    }
    return key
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

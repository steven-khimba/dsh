import CryptoKit
import Foundation

enum EncryptedFileVaultError: Error, Equatable, Sendable {
  case invalidKey
  case recordTooLarge
  case storageFull
  case corruptRecord
}

actor EncryptedFileVault {
  private static let suffix = ".sealed"

  private let directory: URL
  private let domain: String
  private let key: SymmetricKey
  private let maximumRecordBytes: Int
  private let maximumStorageBytes: Int
  private let fileManager: FileManager

  init(
    directory: URL,
    domain: String,
    keyStore: any ProtectedKeyStoring,
    maximumRecordBytes: Int,
    maximumStorageBytes: Int,
    fileManager: FileManager = .default
  ) throws {
    let material = try keyStore.loadOrCreateKey()
    guard material.count == 32 else { throw EncryptedFileVaultError.invalidKey }
    self.directory = directory
    self.domain = domain
    self.key = SymmetricKey(data: material)
    self.maximumRecordBytes = maximumRecordBytes
    self.maximumStorageBytes = maximumStorageBytes
    self.fileManager = fileManager
    try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
    try fileManager.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
      ofItemAtPath: directory.path
    )
  }

  func write(_ plaintext: Data, identifier: String) throws {
    _ = try write(plaintext, identifier: identifier, onlyIfAbsent: false)
  }

  func writeIfAbsent(_ plaintext: Data, identifier: String) throws -> Bool {
    try write(plaintext, identifier: identifier, onlyIfAbsent: true)
  }

  private func write(_ plaintext: Data, identifier: String, onlyIfAbsent: Bool) throws -> Bool {
    guard plaintext.count <= maximumRecordBytes else {
      throw EncryptedFileVaultError.recordTooLarge
    }
    let url = fileURL(identifier: identifier)
    guard !onlyIfAbsent || !fileManager.fileExists(atPath: url.path) else { return false }
    let name = url.lastPathComponent
    let sealed = try AES.GCM.seal(
      plaintext, using: key, authenticating: authenticatedData(name: name))
    guard let combined = sealed.combined else { throw EncryptedFileVaultError.corruptRecord }
    let currentBytes = try storedBytes(excluding: url)
    guard currentBytes + combined.count <= maximumStorageBytes else {
      throw EncryptedFileVaultError.storageFull
    }
    try combined.write(
      to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    return true
  }

  func read(identifier: String) throws -> Data? {
    let url = fileURL(identifier: identifier)
    guard fileManager.fileExists(atPath: url.path) else { return nil }
    do {
      let combined = try Data(contentsOf: url, options: .mappedIfSafe)
      let box = try AES.GCM.SealedBox(combined: combined)
      let plaintext = try AES.GCM.open(
        box, using: key, authenticating: authenticatedData(name: url.lastPathComponent))
      guard plaintext.count <= maximumRecordBytes else {
        throw EncryptedFileVaultError.corruptRecord
      }
      return plaintext
    } catch let error as EncryptedFileVaultError {
      throw error
    } catch {
      throw EncryptedFileVaultError.corruptRecord
    }
  }

  func remove(identifier: String) throws {
    let url = fileURL(identifier: identifier)
    if fileManager.fileExists(atPath: url.path) { try fileManager.removeItem(at: url) }
  }

  /// Removes a record file by its on-disk stem (as returned by recordsForPurge).
  func removeRecord(stem: String) throws {
    let url = directory.appendingPathComponent(stem + Self.suffix, isDirectory: false)
    if fileManager.fileExists(atPath: url.path) { try fileManager.removeItem(at: url) }
  }

  func removeAll() throws {
    for url in try recordURLs() { try fileManager.removeItem(at: url) }
  }

  /// Reads records for access-revocation cleanup. Corrupt ciphertext cannot
  /// reveal its scope, so it is deleted instead of retaining private bytes or
  /// blocking cleanup of the remaining records.
  func recordsForPurge() throws -> [(identifier: String, data: Data)] {
    var records: [(identifier: String, data: Data)] = []
    for url in try recordURLs() {
      do {
        let combined = try Data(contentsOf: url, options: .mappedIfSafe)
        let box = try AES.GCM.SealedBox(combined: combined)
        let data = try AES.GCM.open(
          box, using: key, authenticating: authenticatedData(name: url.lastPathComponent))
        guard data.count <= maximumRecordBytes else { throw EncryptedFileVaultError.corruptRecord }
        records.append((url.deletingPathExtension().lastPathComponent, data))
      } catch {
        try fileManager.removeItem(at: url)
      }
    }
    return records
  }

  private func fileURL(identifier: String) -> URL {
    let digest = SHA256.hash(data: Data(identifier.utf8)).map { String(format: "%02x", $0) }
      .joined()
    return directory.appendingPathComponent(digest + Self.suffix, isDirectory: false)
  }

  private func authenticatedData(name: String) -> Data {
    Data("\(domain)\u{0}\(name)".utf8)
  }

  private func recordURLs() throws -> [URL] {
    try fileManager.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
      options: [.skipsHiddenFiles]
    ).filter { $0.pathExtension == String(Self.suffix.dropFirst()) }
  }

  private func storedBytes(excluding replacement: URL) throws -> Int {
    try recordURLs().reduce(into: 0) { total, url in
      guard url != replacement else { return }
      total += try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    }
  }
}

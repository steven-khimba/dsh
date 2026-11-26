import CryptoKit
import Foundation

struct DocumentStorageScope: Hashable, Sendable {
  let userID: String
  let organisationID: String
  let workspaceID: String
}

actor ProtectedDocumentStore {
  static let maximumFileBytes = 50 * 1024 * 1024

  private let root: URL
  private let fileManager: FileManager
  private let maximumStorageBytes: Int

  init(
    root: URL = FileManager.default.temporaryDirectory
      .appendingPathComponent("reagent-protected-documents", isDirectory: true),
    maximumStorageBytes: Int = 100 * 1024 * 1024,
    fileManager: FileManager = .default
  ) throws {
    self.root = root
    self.maximumStorageBytes = maximumStorageBytes
    self.fileManager = fileManager
    // Preview files are session cache only. Clear anything left by a prior crash on launch.
    try? fileManager.removeItem(at: root)
    try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
    try (root as NSURL).setResourceValue(true, forKey: .isExcludedFromBackupKey)
  }

  func store(
    _ data: Data,
    filename: String,
    expectedBytes: Int,
    expectedDigest: String?,
    scope: DocumentStorageScope,
    preservingFilename: Bool = false
  ) throws -> URL {
    guard expectedBytes >= 0, expectedBytes <= Self.maximumFileBytes else {
      throw DocumentConsumerError.fileTooLarge
    }
    guard data.count == expectedBytes else { throw DocumentConsumerError.contentChanged }
    if let expectedDigest {
      guard Self.validDigest(expectedDigest), Self.digest(data) == expectedDigest else {
        throw DocumentConsumerError.contentChanged
      }
    }
    let scopeDirectory = root.appendingPathComponent(Self.scopeName(scope), isDirectory: true)
    try fileManager.createDirectory(at: scopeDirectory, withIntermediateDirectories: true)
    let currentBytes = try storedBytes(in: root)
    guard currentBytes + data.count <= maximumStorageBytes else {
      throw DocumentConsumerError.responseTooLarge
    }
    let destination = try resultURL(filename, in: scopeDirectory, preservingFilename: preservingFilename)
    do {
      return try write(data, to: destination)
    } catch {
      guard preservingFilename, Self.isInvalidFilename(error) else { throw error }
      let fallback = try resultURL(Self.fallbackExportName(filename), in: scopeDirectory, preservingFilename: true)
      return try write(data, to: fallback)
    }
  }

  func remove(_ urls: [URL]) {
    for url in urls where url.path.hasPrefix(root.path + "/") {
      try? fileManager.removeItem(at: url)
      let parent = url.deletingLastPathComponent()
      if UUID(uuidString: parent.lastPathComponent) != nil,
        (try? fileManager.contentsOfDirectory(atPath: parent.path).isEmpty) == true {
        try? fileManager.removeItem(at: parent)
      }
    }
  }

  private func resultURL(_ filename: String, in directory: URL, preservingFilename: Bool) throws -> URL {
    let identifier = UUID().uuidString
    guard preservingFilename else {
      return directory.appendingPathComponent(identifier + Self.safeExtension(filename))
    }
    let destination = directory.appendingPathComponent(identifier, isDirectory: true)
    try fileManager.createDirectory(at: destination, withIntermediateDirectories: false)
    return destination.appendingPathComponent(Self.safeExportFilename(filename), isDirectory: false)
  }

  private func write(_ data: Data, to destination: URL) throws -> URL {
    do {
      try data.write(to: destination, options: [.atomic, .completeFileProtection])
      try (destination as NSURL).setResourceValue(true, forKey: .isExcludedFromBackupKey)
      return destination
    } catch {
      remove([destination])
      throw error
    }
  }

  static func safeExportFilename(_ filename: String) -> String {
    isSafeExportName(filename) ? filename : fallbackExportName(filename)
  }

  private static func fallbackExportName(_ filename: String) -> String {
    "Result" + safeExtension(filename)
  }

  private static func isInvalidFilename(_ error: Error) -> Bool {
    let invalidCodes = [Int(POSIXErrorCode.EILSEQ.rawValue), Int(POSIXErrorCode.ENAMETOOLONG.rawValue)]
    var current: NSError? = error as NSError
    for _ in 0..<3 {
      guard let candidate = current else { return false }
      if candidate.domain == NSCocoaErrorDomain, candidate.code == CocoaError.fileWriteInvalidFileName.rawValue {
        return true
      }
      if candidate.domain == NSPOSIXErrorDomain, invalidCodes.contains(candidate.code) {
        return true
      }
      current = candidate.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return false
  }

  private static func isSafeExportName(_ filename: String) -> Bool {
    !filename.isEmpty && filename.utf8.count <= 255 && !filename.hasPrefix(".")
      && filename.rangeOfCharacter(from: .controlCharacters) == nil
      && !filename.contains("/") && !filename.contains("\\") && !filename.contains(":")
  }

  func purge(scope: DocumentStorageScope) {
    try? fileManager.removeItem(
      at: root.appendingPathComponent(Self.scopeName(scope), isDirectory: true))
  }

  func purgeAll() {
    try? fileManager.removeItem(at: root)
    try? fileManager.createDirectory(at: root, withIntermediateDirectories: true)
    try? (root as NSURL).setResourceValue(true, forKey: .isExcludedFromBackupKey)
  }

  private func storedBytes(in directory: URL) throws -> Int {
    guard
      let enumerator = fileManager.enumerator(
        at: directory, includingPropertiesForKeys: [.fileSizeKey], options: [.skipsHiddenFiles]
      )
    else { return 0 }
    var total = 0
    for case let url as URL in enumerator {
      total += try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    }
    return total
  }

  private static func safeExtension(_ filename: String) -> String {
    let bytes = URL(fileURLWithPath: filename).pathExtension.lowercased().utf8
    guard (1...12).contains(bytes.count),
      bytes.allSatisfy({ (48...57).contains($0) || (97...122).contains($0) }) else { return "" }
    return "." + String(decoding: bytes, as: UTF8.self)
  }

  private static func scopeName(_ scope: DocumentStorageScope) -> String {
    digest(Data("\(scope.userID)\u{0}\(scope.organisationID)\u{0}\(scope.workspaceID)".utf8))
  }

  static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  static func validDigest(_ value: String) -> Bool {
    value.count == 64 && value.allSatisfy { $0.isHexDigit && !$0.isUppercase }
  }
}

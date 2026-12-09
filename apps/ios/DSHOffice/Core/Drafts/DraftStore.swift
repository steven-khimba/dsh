import Foundation

struct DraftScope: Codable, Equatable, Hashable, Sendable {
  let userID: String
  let organisationID: String
  let workspaceID: String
  let kind: String
  let resourceID: String

  var storageIdentifier: String {
    [userID, organisationID, workspaceID, kind, resourceID].joined(separator: "\u{0}")
  }
}

struct PrivateDraft: Codable, Equatable, Sendable {
  let version: Int
  let scope: DraftScope
  let baseRevision: String
  let authoredContent: Data
  let updatedAt: Date
  let expiresAt: Date
}

enum DraftRestoration: Equatable, Sendable {
  case unavailable
  case unauthorized
  case revisionChanged(updatedAt: Date)
  case available(PrivateDraft)
}

actor PrivateDraftStore {
  static let retention: TimeInterval = 30 * 24 * 60 * 60

  private let vault: EncryptedFileVault
  private let maximumDraftBytes: Int
  private let now: @Sendable () -> Date
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()

  init(
    directory: URL,
    maximumDraftBytes: Int = 512 * 1024,
    maximumStorageBytes: Int = 8 * 1024 * 1024,
    now: @escaping @Sendable () -> Date = Date.init
  ) throws {
    try self.init(
      directory: directory,
      keyStore: KeychainProtectedKeyStore(account: "private-drafts-encryption-v1"),
      maximumDraftBytes: maximumDraftBytes,
      maximumStorageBytes: maximumStorageBytes,
      now: now
    )
  }

  init(
    directory: URL,
    keyStore: any ProtectedKeyStoring,
    maximumDraftBytes: Int = 512 * 1024,
    maximumStorageBytes: Int = 8 * 1024 * 1024,
    now: @escaping @Sendable () -> Date = Date.init
  ) throws {
    vault = try EncryptedFileVault(
      directory: directory,
      domain: "reagent-private-drafts-v1",
      keyStore: keyStore,
      maximumRecordBytes: maximumDraftBytes * 2 + 4096,
      maximumStorageBytes: maximumStorageBytes
    )
    self.maximumDraftBytes = maximumDraftBytes
    self.now = now
  }

  func save(scope: DraftScope, baseRevision: String, authoredContent: Data) async throws {
    _ = try await persist(
      scope: scope, baseRevision: baseRevision, authoredContent: authoredContent, onlyIfAbsent: false
    )
  }

  func installIfAbsent(scope: DraftScope, baseRevision: String, authoredContent: Data) async throws -> Bool {
    try await persist(
      scope: scope, baseRevision: baseRevision, authoredContent: authoredContent, onlyIfAbsent: true
    )
  }

  private func persist(
    scope: DraftScope,
    baseRevision: String,
    authoredContent: Data,
    onlyIfAbsent: Bool
  ) async throws -> Bool {
    guard authoredContent.count <= maximumDraftBytes else {
      throw EncryptedFileVaultError.recordTooLarge
    }
    let savedAt = now()
    let draft = PrivateDraft(
      version: 1,
      scope: scope,
      baseRevision: baseRevision,
      authoredContent: authoredContent,
      updatedAt: savedAt,
      expiresAt: savedAt.addingTimeInterval(Self.retention)
    )
    let encoded = try encoder.encode(draft)
    if onlyIfAbsent {
      return try await vault.writeIfAbsent(encoded, identifier: scope.storageIdentifier)
    }
    try await vault.write(encoded, identifier: scope.storageIdentifier)
    return true
  }

  func restore(
    scope: DraftScope,
    currentRevision: String,
    isAuthorized: @Sendable () async throws -> Bool
  ) async throws -> DraftRestoration {
    guard let data = try await vault.read(identifier: scope.storageIdentifier) else {
      return .unavailable
    }
    let draft = try decode(data, expectedScope: scope)
    guard draft.expiresAt > now() else {
      try await vault.remove(identifier: scope.storageIdentifier)
      return .unavailable
    }
    guard try await isAuthorized() else {
      try await vault.remove(identifier: scope.storageIdentifier)
      return .unauthorized
    }
    guard draft.baseRevision == currentRevision else {
      return .revisionChanged(updatedAt: draft.updatedAt)
    }
    return .available(draft)
  }

  func remove(scope: DraftScope) async throws {
    try await vault.remove(identifier: scope.storageIdentifier)
  }

  func purge(userID: String, organisationID: String? = nil, workspaceID: String? = nil) async throws {
    for record in try await vault.recordsForPurge() {
      let draft = try decode(record.data)
      if draft.scope.userID == userID,
        organisationID.map({ $0 == draft.scope.organisationID }) ?? true,
        workspaceID.map({ $0 == draft.scope.workspaceID }) ?? true {
        try await vault.remove(identifier: draft.scope.storageIdentifier)
      }
    }
  }

  func purgeAll() async throws {
    try await vault.removeAll()
  }

  /// Opportunistic sweep of expired drafts at scope entry. Expiry is also
  /// enforced lazily on restore, so a failure here is not fatal to callers.
  func sweepExpired() async throws {
    for record in try await vault.recordsForPurge() {
      do {
        let draft = try decode(record.data)
        if draft.expiresAt <= now() {
          try await vault.remove(identifier: draft.scope.storageIdentifier)
        }
      } catch {
        try await vault.removeRecord(stem: record.identifier)
      }
    }
  }

  private func decode(_ data: Data, expectedScope: DraftScope? = nil) throws -> PrivateDraft {
    guard let draft = try? decoder.decode(PrivateDraft.self, from: data),
      draft.version == 1,
      expectedScope.map({ $0 == draft.scope }) ?? true
    else {
      throw EncryptedFileVaultError.corruptRecord
    }
    return draft
  }
}

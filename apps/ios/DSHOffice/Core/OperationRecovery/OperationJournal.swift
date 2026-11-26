import CryptoKit
import Foundation

struct OperationScope: Codable, Equatable, Hashable, Sendable {
  let userID: String
  let organisationID: String
  let workspaceID: String
  let owner: String
  let resourceID: String
}

struct PendingOperation: Codable, Equatable, Sendable {
  let version: Int
  let scope: OperationScope
  let requestID: UUID
  let payload: Data
  let payloadFingerprint: String
  let baseRevision: String?
  let startedAt: Date
  let retryDeadline: Date

  var storageIdentifier: String { requestID.uuidString.lowercased() }
}

enum OperationRecoveryDecision: Equatable, Sendable {
  case retryExact(PendingOperation)
  case reviewRequired(PendingOperation)
  case unavailable
}

enum OperationJournalError: Error, Equatable, Sendable {
  case requestIdentityConflict
  case invalidDeadline
  case payloadTooLarge
  case corruptRecord
}

actor OperationJournal {
  private let vault: EncryptedFileVault
  private let maximumPayloadBytes: Int
  private let now: @Sendable () -> Date
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()

  init(
    directory: URL,
    maximumPayloadBytes: Int = 64 * 1024,
    maximumStorageBytes: Int = 2 * 1024 * 1024,
    now: @escaping @Sendable () -> Date = Date.init
  ) throws {
    try self.init(
      directory: directory,
      keyStore: KeychainProtectedKeyStore(account: "operation-journal-encryption-v1"),
      maximumPayloadBytes: maximumPayloadBytes,
      maximumStorageBytes: maximumStorageBytes,
      now: now
    )
  }

  init(
    directory: URL,
    keyStore: any ProtectedKeyStoring,
    maximumPayloadBytes: Int = 64 * 1024,
    maximumStorageBytes: Int = 2 * 1024 * 1024,
    now: @escaping @Sendable () -> Date = Date.init
  ) throws {
    vault = try EncryptedFileVault(
      directory: directory,
      domain: "reagent-operation-journal-v1",
      keyStore: keyStore,
      maximumRecordBytes: maximumPayloadBytes * 2 + 4096,
      maximumStorageBytes: maximumStorageBytes
    )
    self.maximumPayloadBytes = maximumPayloadBytes
    self.now = now
  }

  @discardableResult
  func begin(
    scope: OperationScope,
    requestID: UUID,
    payload: Data,
    baseRevision: String?,
    retryDeadline: Date
  ) async throws -> PendingOperation {
    let startedAt = now()
    guard retryDeadline > startedAt else { throw OperationJournalError.invalidDeadline }
    guard payload.count <= maximumPayloadBytes else { throw OperationJournalError.payloadTooLarge }
    let candidate = PendingOperation(
      version: 1,
      scope: scope,
      requestID: requestID,
      payload: payload,
      payloadFingerprint: Self.fingerprint(payload),
      baseRevision: baseRevision,
      startedAt: startedAt,
      retryDeadline: retryDeadline
    )
    if let existingData = try await vault.read(identifier: candidate.storageIdentifier) {
      let existing = try decode(existingData)
      guard existing.requestID == requestID,
        existing.scope == scope,
        existing.payload == payload,
        existing.payloadFingerprint == candidate.payloadFingerprint,
        existing.baseRevision == baseRevision
      else {
        throw OperationJournalError.requestIdentityConflict
      }
      return existing
    }
    try await vault.write(encoder.encode(candidate), identifier: candidate.storageIdentifier)
    return candidate
  }

  func decision(requestID: UUID, scope: OperationScope, payload: Data) async throws
    -> OperationRecoveryDecision {
    guard let data = try await vault.read(identifier: requestID.uuidString.lowercased()) else {
      return .unavailable
    }
    let operation = try decode(data)
    guard operation.requestID == requestID,
      operation.scope == scope,
      operation.payload == payload,
      operation.payloadFingerprint == Self.fingerprint(payload)
    else {
      throw OperationJournalError.requestIdentityConflict
    }
    return operation.retryDeadline > now() ? .retryExact(operation) : .reviewRequired(operation)
  }

  func settle(requestID: UUID) async throws {
    try await vault.remove(identifier: requestID.uuidString.lowercased())
  }

  /// Returns persisted operations for explicit user or feature reconciliation.
  /// Reading does not transmit or retry an operation.
  func pending(scope: OperationScope) async throws -> [PendingOperation] {
    try await vault.recordsForPurge()
      .map { try decode($0.data) }
      .filter { $0.scope == scope }
      .sorted { left, right in
        left.startedAt == right.startedAt
          ? left.requestID.uuidString < right.requestID.uuidString
          : left.startedAt < right.startedAt
      }
  }

  /// Finds operations across resource identifiers for one exact authenticated owner scope.
  /// Discovery is local only; callers must explicitly reconcile or retry each returned operation.
  func pending(
    userID: String,
    organisationID: String,
    workspaceID: String,
    owner: String
  ) async throws -> [PendingOperation] {
    try await vault.recordsForPurge()
      .map { try decode($0.data) }
      .filter {
        $0.scope.userID == userID
          && $0.scope.organisationID == organisationID
          && $0.scope.workspaceID == workspaceID
          && $0.scope.owner == owner
      }
      .sorted { left, right in
        left.startedAt == right.startedAt
          ? left.requestID.uuidString < right.requestID.uuidString
          : left.startedAt < right.startedAt
      }
  }

  func purge(userID: String, organisationID: String? = nil, workspaceID: String? = nil) async throws {
    for record in try await vault.recordsForPurge() {
      let operation = try decode(record.data)
      if operation.scope.userID == userID,
        organisationID.map({ $0 == operation.scope.organisationID }) ?? true,
        workspaceID.map({ $0 == operation.scope.workspaceID }) ?? true {
        try await vault.remove(identifier: operation.storageIdentifier)
      }
    }
  }

  func purgeAll() async throws {
    try await vault.removeAll()
  }

  private func decode(_ data: Data) throws -> PendingOperation {
    guard let operation = try? decoder.decode(PendingOperation.self, from: data),
      operation.version == 1,
      operation.payloadFingerprint == Self.fingerprint(operation.payload),
      operation.retryDeadline > operation.startedAt
    else {
      throw OperationJournalError.corruptRecord
    }
    return operation
  }

  private static func fingerprint(_ payload: Data) -> String {
    SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()
  }
}

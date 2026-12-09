import Foundation

actor InspectionPhotoStore {
    static let maximumBytes = 1_500_000
    private static let rootName = "inspection-photo-drafts"
    private let directory: URL
    private let legacyDirectory: URL
    private let userId: String
    private let organisationId: String
    private let workspaceId: String
    private let retention: TimeInterval = 2 * 24 * 60 * 60

    init(userId: String, organisationId: String, workspaceId: String) {
        self.userId = userId
        self.organisationId = organisationId
        self.workspaceId = workspaceId
        let scope = Data([userId, organisationId, workspaceId].joined(separator: "\u{0}").utf8)
        let name = ProtectedDocumentStore.digest(scope)
        directory = URL.applicationSupportDirectory.appending(path: Self.rootName)
            .appending(path: name)
        legacyDirectory = URL.cachesDirectory.appending(path: Self.rootName)
            .appending(path: name)
    }

    func pending(caseId: String, revision: Int) throws -> Data? {
        try prune()
        // Pending retries may predate the move out of caches; read the legacy
        // directory when the current one has no file for this case.
        for base in [directory, legacyDirectory] {
            let file = base.appending(path: digest(caseId: caseId, revision: revision) + ".jpg")
            do {
                let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard (1...Self.maximumBytes).contains(size) else { throw InspectionPhotoError.invalidImage }
                return try Data(contentsOf: file)
            } catch CocoaError.fileReadNoSuchFile {
                continue
            } catch CocoaError.fileNoSuchFile {
                continue
            }
        }
        return nil
    }

    func save(_ data: Data, caseId: String, revision: Int) throws {
        guard (1...Self.maximumBytes).contains(data.count) else { throw InspectionPhotoError.invalidImage }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try (directory as NSURL).setResourceValue(true, forKey: .isExcludedFromBackupKey)
        try prune()
        let file = url(caseId: caseId, revision: revision)
        let count = try FileManager.default.contentsOfDirectory(atPath: directory.path).count
        guard FileManager.default.fileExists(atPath: file.path) || count < 12 else {
            throw InspectionPhotoError.draftLimit
        }
        try data.write(to: file, options: [.atomic, .completeFileProtection])
    }

    func discard(caseId: String, revision: Int) throws {
        for base in [directory, legacyDirectory] {
            let file = base.appending(path: digest(caseId: caseId, revision: revision) + ".jpg")
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        }
    }

    /// Removes every pending photo in this store's current and legacy directories.
    func purge() throws {
        try Self.purgeScope(userId: userId, organisationId: organisationId, workspaceId: workspaceId)
    }

    /// Removes one scope's pending photos without needing a live store instance.
    static func purgeScope(userId: String, organisationId: String, workspaceId: String) throws {
        let scope = Data([userId, organisationId, workspaceId].joined(separator: "\u{0}").utf8)
        let name = ProtectedDocumentStore.digest(scope)
        for root in [URL.applicationSupportDirectory, URL.cachesDirectory] {
            let directory = root.appending(path: rootName).appending(path: name)
            if FileManager.default.fileExists(atPath: directory.path) {
                try FileManager.default.removeItem(at: directory)
            }
        }
    }

    /// Removes every scope's pending photos (unrecoverable-auth cleanup).
    static func purgeAll() throws {
        for root in [URL.applicationSupportDirectory, URL.cachesDirectory] {
            let directory = root.appending(path: rootName)
            if FileManager.default.fileExists(atPath: directory.path) {
                try FileManager.default.removeItem(at: directory)
            }
        }
    }

    private func digest(caseId: String, revision: Int) -> String {
        ProtectedDocumentStore.digest(Data("\(caseId):\(revision)".utf8))
    }

    private func url(caseId: String, revision: Int) -> URL {
        directory.appending(path: digest(caseId: caseId, revision: revision) + ".jpg")
    }

    private func prune() throws {
        for base in [directory, legacyDirectory] {
            guard FileManager.default.fileExists(atPath: base.path) else { continue }
            let entries = try FileManager.default.contentsOfDirectory(
                at: base, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]
            )
            for file in entries where file.pathExtension == "jpg" {
                let modified = try file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
                if let modified, Date().timeIntervalSince(modified) > retention {
                    try FileManager.default.removeItem(at: file)
                }
            }
        }
    }
}

enum InspectionPhotoError: Error { case invalidImage, draftLimit, invalidResponse }

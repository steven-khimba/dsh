import Foundation

actor InspectionPhotoStore {
    static let maximumBytes = 1_500_000
    private let directory: URL
    private let retention: TimeInterval = 2 * 24 * 60 * 60

    init(userId: String, organisationId: String, workspaceId: String) {
        let scope = Data([userId, organisationId, workspaceId].joined(separator: "\u{0}").utf8)
        directory = URL.cachesDirectory.appending(path: "inspection-photo-drafts")
            .appending(path: ProtectedDocumentStore.digest(scope))
    }

    func pending(caseId: String, revision: Int) throws -> Data? {
        try prune()
        let file = url(caseId: caseId, revision: revision)
        do {
            let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard (1...Self.maximumBytes).contains(size) else { throw InspectionPhotoError.invalidImage }
            return try Data(contentsOf: file)
        } catch CocoaError.fileReadNoSuchFile {
            return nil
        } catch CocoaError.fileNoSuchFile {
            return nil
        }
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
        let file = url(caseId: caseId, revision: revision)
        if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
    }

    private func url(caseId: String, revision: Int) -> URL {
        let digest = ProtectedDocumentStore.digest(Data("\(caseId):\(revision)".utf8))
        return directory.appending(path: digest + ".jpg")
    }

    private func prune() throws {
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        let entries = try FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]
        )
        for file in entries where file.pathExtension == "jpg" {
            let modified = try file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
            if let modified, Date().timeIntervalSince(modified) > retention {
                try FileManager.default.removeItem(at: file)
            }
        }
    }
}

enum InspectionPhotoError: Error { case invalidImage, draftLimit, invalidResponse }

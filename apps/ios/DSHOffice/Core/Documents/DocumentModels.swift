import Foundation

struct WorkspaceFile: Decodable, Equatable, Identifiable, Sendable {
  enum Kind: String, Decodable, Sendable { case source, generated }

  let id: UUID
  let filename: String
  let contentType: String
  let bytes: Int
  let digest: String
  let kind: Kind
  let version: Int
  let createdAt: Double
}

struct WorkspaceFilePage: Decodable, Equatable, Sendable {
  let revision: String
  let items: [WorkspaceFile]
  let nextCursor: String?
}

struct DocumentPreviewPage: Decodable, Equatable, Sendable {
  let page: Int
  let width: Int
  let height: Int
  let text: String?
  let url: String
}

struct DocumentPreviewManifest: Decodable, Equatable, Sendable {
  enum Status: String, Decodable, Sendable { case preparing, ready, failed }

  let previewId: String
  let status: Status
  let filename: String
  let contentType: String
  let converted: Bool
  let spreadsheetLayout: Bool
  let downloadUrl: String
  let error: String?
  let pageCount: Int?
  let pages: [DocumentPreviewPage]?
}

enum DocumentPresentationKind: Equatable, Sendable {
  case pdf
  case image
  case audio
  case video
  case renderedPages
}

struct DocumentPresentation: Identifiable, Equatable, Sendable {
  let id: UUID
  let filename: String
  let kind: DocumentPresentationKind
  let files: [URL]
}

struct DocumentExport: Identifiable, Equatable, Sendable {
  let id: UUID
  let url: URL
}

struct ConversationResultReference: Equatable, Sendable {
  let conversationID: String
  let referenceID: String
  let filename: String
  let contentType: String
  let version: Int
  let digest: String
  let bytes: Int

  var isValid: Bool {
    !conversationID.isEmpty && conversationID.utf16.count <= 256
      && conversationID != "." && conversationID != ".."
      && UUID(uuidString: referenceID) != nil
      && !filename.isEmpty && filename.utf16.count <= 512 && !contentType.isEmpty && contentType.utf16.count <= 256
      && version > 0 && (1...ProtectedDocumentStore.maximumFileBytes).contains(bytes)
      && ProtectedDocumentStore.validDigest(digest)
  }

  var leafFilename: String { filename.split(separator: "/").last.map(String.init) ?? "Result" }

  var displayFilename: String { ProtectedDocumentStore.safeExportFilename(leafFilename) }
}

enum DocumentConsumerError: Error, Equatable, Sendable {
  case invalidMetadata
  case fileTooLarge
  case responseTooLarge
  case contentChanged
  case unexpectedContentType
  case unsupportedContentType
  case previewFailed(String)
  case previewTimedOut
  case unsafeURL
}

import Foundation
import ImageIO

protocol WorkspaceFileServing: Sendable {
  func files(cursor: String?) async throws -> WorkspaceFilePage
  func file(id: UUID) async throws -> WorkspaceFile
  func presentation(for file: WorkspaceFile) async throws -> DocumentPresentation
  func exportFile(_ file: WorkspaceFile) async throws -> DocumentExport
  func close(_ presentation: DocumentPresentation) async
  func closeExport(_ export: DocumentExport) async
  func purgeDocuments() async
}

protocol CRMDocumentPreviewServing: Sendable {
  func crmPresentation(documentID: String) async throws -> DocumentPresentation
}

protocol ConversationResultServing: Sendable {
  func resultPresentation(_ result: ConversationResultReference) async throws -> DocumentPresentation
  func exportResult(_ result: ConversationResultReference) async throws -> DocumentExport
  func close(_ presentation: DocumentPresentation) async
  func closeExport(_ export: DocumentExport) async
}

actor LiveDocumentRepository: WorkspaceFileServing, CRMDocumentPreviewServing, ConversationResultServing {
  private static let previewTimeout: Duration = .seconds(180)
  private static let previewPollInterval: Duration = .milliseconds(500)

  private static let officeTypes: Set<String> = [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ]

  private let api: APIClient
  private let tokens: any AccessTokenProviding
  private let organisationID: String
  private let scope: DocumentStorageScope
  private let downloads: DocumentDownloadClient
  private let store: ProtectedDocumentStore
  private let previewNow: @Sendable () -> ContinuousClock.Instant
  private let previewSleep: @Sendable (Duration) async throws -> Void
  private var scopeRetired = false

  init(
    api: APIClient,
    baseURL: URL,
    tokens: any AccessTokenProviding,
    userID: String,
    organisationID: String,
    workspaceID: String,
    store: ProtectedDocumentStore,
    downloadTransport: any HTTPTransport = URLSessionHTTPTransport(),
    previewNow: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock().now },
    previewSleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  ) {
    self.api = api
    self.tokens = tokens
    self.organisationID = organisationID
    scope = DocumentStorageScope(
      userID: userID, organisationID: organisationID, workspaceID: workspaceID
    )
    downloads = DocumentDownloadClient(
      baseURL: baseURL, tokens: tokens, organisationID: organisationID, transport: downloadTransport
    )
    self.store = store
    self.previewNow = previewNow
    self.previewSleep = previewSleep
  }

  func files(cursor: String?) async throws -> WorkspaceFilePage {
    let token = try await tokens.validAccessToken()
    var query = [URLQueryItem(name: "limit", value: "50")]
    if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
    let page: WorkspaceFilePage = try await api.get(
      path: "/api/mobile/v1/files", queryItems: query,
      authentication: .bearer(token), organisationId: organisationID
    )
    guard page.items.allSatisfy(Self.valid) else { throw DocumentConsumerError.invalidMetadata }
    return page
  }

  func file(id: UUID) async throws -> WorkspaceFile {
    try checkScope()
    let response: WorkspaceFileResponse = try await api.get(
      pathSegments: ["api", "mobile", "v1", "files", id.uuidString.lowercased()],
      authentication: .bearer(tokens.validAccessToken()), organisationId: organisationID
    )
    try checkScope()
    guard response.file.id == id, Self.valid(response.file) else { throw DocumentConsumerError.invalidMetadata }
    return response.file
  }

  func presentation(for file: WorkspaceFile) async throws -> DocumentPresentation {
    guard Self.valid(file) else { throw DocumentConsumerError.invalidMetadata }
    try checkScope()
    if Self.officeTypes.contains(Self.mimeType(file.contentType)) {
      return try await renderedPresentation(source: .workspace(file))
    }
    guard let kind = Self.nativeKind(file.contentType) else {
      // Active HTML and unknown formats are intentionally not loaded into a web view.
      throw DocumentConsumerError.unsupportedContentType
    }
    let data = try await downloads.exactContent(file)
    return try await mediaPresentation(
      data, kind: kind, filename: file.filename, bytes: file.bytes, digest: file.digest
    )
  }

  static func canPreviewFile(_ file: WorkspaceFile) -> Bool {
    valid(file) && (officeTypes.contains(mimeType(file.contentType)) || nativeKind(file.contentType) != nil)
  }

  func exportFile(_ file: WorkspaceFile) async throws -> DocumentExport {
    guard Self.valid(file) else { throw DocumentConsumerError.invalidMetadata }
    try checkScope()
    let data = try await downloads.exactContent(file)
    let leaf = file.filename.split(separator: "/").last.map(String.init) ?? "File"
    let url = try await protect(
      data, filename: ProtectedDocumentStore.safeExportFilename(leaf), bytes: file.bytes,
      digest: file.digest, preservingFilename: true
    )
    return DocumentExport(id: UUID(), url: url)
  }

  func close(_ presentation: DocumentPresentation) async { await store.remove(presentation.files) }

  func purgeDocuments() async {
    scopeRetired = true
    await store.purge(scope: scope)
  }

  func crmPresentation(documentID: String) async throws -> DocumentPresentation {
    try await renderedPresentation(source: .crm(documentID))
  }

  static func canPreviewResult(_ result: ConversationResultReference) -> Bool {
    if officeTypes.contains(mimeType(result.contentType)) { return result.bytes <= 20 * 1024 * 1024 }
    return nativeKind(result.contentType) != nil
  }

  func resultPresentation(_ result: ConversationResultReference) async throws -> DocumentPresentation {
    guard result.isValid else { throw DocumentConsumerError.invalidMetadata }
    try checkScope()
    if Self.officeTypes.contains(Self.mimeType(result.contentType)) {
      guard Self.canPreviewResult(result) else { throw DocumentConsumerError.fileTooLarge }
      return try await renderedPresentation(source: .result(result), displayFilename: result.displayFilename)
    }
    guard let kind = Self.nativeKind(result.contentType) else { throw DocumentConsumerError.unsupportedContentType }
    let data = try await downloads.exactResult(result)
    return try await mediaPresentation(
      data, kind: kind, filename: result.displayFilename, bytes: result.bytes, digest: result.digest
    )
  }

  func exportResult(_ result: ConversationResultReference) async throws -> DocumentExport {
    guard result.isValid else { throw DocumentConsumerError.invalidMetadata }
    try checkScope()
    let data = try await downloads.exactResult(result)
    let url = try await protect(
      data, filename: result.displayFilename, bytes: result.bytes, digest: result.digest, preservingFilename: true
    )
    return DocumentExport(id: UUID(), url: url)
  }

  func closeExport(_ export: DocumentExport) async { await store.remove([export.url]) }

  private func mediaPresentation(
    _ data: Data, kind: DocumentPresentationKind, filename: String, bytes: Int, digest: String
  ) async throws -> DocumentPresentation {
    try checkScope()
    if kind == .image { try Self.validateImage(data) }
    let url = try await protect(data, filename: filename, bytes: bytes, digest: digest)
    return DocumentPresentation(id: UUID(), filename: filename, kind: kind, files: [url])
  }

  private func protect(
    _ data: Data, filename: String, bytes: Int, digest: String?, preservingFilename: Bool = false
  ) async throws -> URL {
    try checkScope()
    let url = try await store.store(
      data, filename: filename, expectedBytes: bytes, expectedDigest: digest,
      scope: scope, preservingFilename: preservingFilename
    )
    do { try checkScope() }
    catch {
      await store.remove([url])
      throw error
    }
    return url
  }

  private func checkScope() throws {
    guard !scopeRetired else { throw CancellationError() }
    try Task.checkCancellation()
  }

  private func renderedPresentation(
    source: PreviewRequest.Source, displayFilename: String? = nil
  ) async throws -> DocumentPresentation {
    try checkScope()
    let deadline = previewNow().advanced(by: Self.previewTimeout)
    let token = try await tokens.validAccessToken()
    var manifest: DocumentPreviewManifest = try await api.post(
      path: "/api/mobile/v1/files/previews", body: PreviewRequest(source: source),
      authentication: .bearer(token), organisationId: organisationID
    )
    try Self.validateManifest(manifest, source: source)
    let previewID = manifest.previewId
    while manifest.status == .preparing {
      guard previewNow() < deadline else { throw DocumentConsumerError.previewTimedOut }
      try await previewSleep(Self.previewPollInterval)
      try checkScope()
      guard previewNow() < deadline else { throw DocumentConsumerError.previewTimedOut }
      manifest = try await downloads.previewStatus(id: previewID)
      guard manifest.previewId == previewID else { throw DocumentConsumerError.contentChanged }
      try Self.validateManifest(manifest, source: source)
    }
    guard manifest.status == .ready, let pages = manifest.pages,
      manifest.pageCount == pages.count, !pages.isEmpty,
      pages.enumerated().allSatisfy({ $0.element.page == $0.offset + 1 })
    else {
      throw DocumentConsumerError.previewFailed(
        manifest.error ?? "Document preview is unavailable.")
    }
    var urls: [URL] = []
    do {
      for page in pages {
        try checkScope()
        guard page.width <= 10_000, page.height <= 10_000,
          page.width <= 40_000_000 / max(page.height, 1)
        else {
          throw DocumentConsumerError.responseTooLarge
        }
        let data = try await downloads.previewPage(
          path: page.url, previewID: manifest.previewId, page: page.page
        )
        try Self.validateImage(data)
        let url = try await protect(
          data, filename: "page-\(page.page).png", bytes: data.count, digest: nil
        )
        urls.append(url)
      }
    } catch {
      await store.remove(urls)
      throw error
    }
    return DocumentPresentation(
      id: UUID(), filename: displayFilename ?? manifest.filename, kind: .renderedPages, files: urls
    )
  }

  private static func validateManifest(_ manifest: DocumentPreviewManifest, source: PreviewRequest.Source) throws {
    switch source {
    case let .workspace(file):
      guard manifest.filename.utf8.elementsEqual(file.filename.utf8),
        mimeType(manifest.contentType) == mimeType(file.contentType) else {
        throw DocumentConsumerError.contentChanged
      }
    case let .result(result):
      guard manifest.filename.utf8.elementsEqual(result.filename.utf8),
        mimeType(manifest.contentType) == mimeType(result.contentType) else {
        throw DocumentConsumerError.contentChanged
      }
    case .crm:
      break
    }
  }

  private static func valid(_ file: WorkspaceFile) -> Bool {
    !file.filename.isEmpty && file.filename.count <= 512
      && !file.contentType.isEmpty && file.contentType.count <= 256
      && file.bytes >= 0 && file.bytes <= ProtectedDocumentStore.maximumFileBytes
      && ProtectedDocumentStore.validDigest(file.digest) && file.version > 0
  }

  private static func nativeKind(_ contentType: String) -> DocumentPresentationKind? {
    let contentType = mimeType(contentType)
    if contentType == "application/pdf" { return .pdf }
    if contentType.hasPrefix("image/") && contentType != "image/svg+xml" { return .image }
    if contentType.hasPrefix("audio/") { return .audio }
    if contentType.hasPrefix("video/") { return .video }
    return nil
  }

  private static func mimeType(_ contentType: String) -> String {
    contentType.split(separator: ";", maxSplits: 1).first?
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
  }

  private static func validateImage(_ data: Data) throws {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int,
      width > 0, height > 0, width <= 10_000, height <= 10_000,
      width <= 40_000_000 / height
    else {
      throw DocumentConsumerError.unexpectedContentType
    }
  }
}

private struct WorkspaceFileResponse: Decodable {
  let file: WorkspaceFile
}

private struct PreviewRequest: Encodable, Sendable {
  enum Source: Encodable, Sendable {
    case workspace(WorkspaceFile)
    case crm(String)
    case result(ConversationResultReference)

    private enum CodingKeys: String, CodingKey {
      case owner, artifactId, artifactVersion, digest, bytes, documentId, sessionId, referenceId
    }

    func encode(to encoder: any Encoder) throws {
      var values = encoder.container(keyedBy: CodingKeys.self)
      switch self {
      case let .workspace(file):
        try values.encode("workspace-file", forKey: .owner)
        try values.encode(file.id.uuidString.lowercased(), forKey: .artifactId)
        try values.encode(file.version, forKey: .artifactVersion)
        try values.encode(file.digest, forKey: .digest)
        try values.encode(file.bytes, forKey: .bytes)
      case let .crm(id):
        try values.encode("crm", forKey: .owner)
        try values.encode(id, forKey: .documentId)
      case let .result(result):
        try values.encode("workspace-result", forKey: .owner)
        try values.encode(result.conversationID, forKey: .sessionId)
        try values.encode(result.referenceID, forKey: .referenceId)
        try values.encode(result.version, forKey: .artifactVersion)
        try values.encode(result.digest, forKey: .digest)
        try values.encode(result.bytes, forKey: .bytes)
      }
    }
  }
  let source: Source
}

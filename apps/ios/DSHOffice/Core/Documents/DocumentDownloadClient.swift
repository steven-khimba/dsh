import Foundation

actor DocumentDownloadClient {
  private let baseURL: URL
  private let tokens: any AccessTokenProviding
  private let organisationID: String
  private let transport: any HTTPTransport
  private let decoder = JSONDecoder()

  init(
    baseURL: URL,
    tokens: any AccessTokenProviding,
    organisationID: String,
    transport: any HTTPTransport = URLSessionHTTPTransport()
  ) {
    self.baseURL = baseURL
    self.tokens = tokens
    self.organisationID = organisationID
    self.transport = transport
  }

  func exactContent(_ file: WorkspaceFile) async throws -> Data {
    let path = "/api/mobile/v1/files/\(file.id.uuidString.lowercased())/content"
    return try await exactContent(
      path: path, version: file.version, digest: file.digest, bytes: file.bytes, contentType: file.contentType
    ) { _ in true }
  }

  func exactResult(_ result: ConversationResultReference) async throws -> Data {
    guard result.isValid else { throw DocumentConsumerError.invalidMetadata }
    let session = try Self.pathSegment(result.conversationID)
    let reference = try Self.pathSegment(result.referenceID)
    let path = "/api/mobile/v1/workspace/conversations/\(session)/results/\(reference)/content"
    return try await exactContent(
      path: path, version: result.version, digest: result.digest, bytes: result.bytes, contentType: result.contentType
    ) { response in
      Self.matchesResult(response, result: result)
    }
  }

  private func exactContent(
    path: String, version: Int, digest: String, bytes: Int, contentType: String,
    validateOwner: (HTTPURLResponse) -> Bool
  ) async throws -> Data {
    guard (0...ProtectedDocumentStore.maximumFileBytes).contains(bytes) else {
      throw DocumentConsumerError.fileTooLarge
    }
    let (data, response) = try await request(
      path: path,
      query: [
        URLQueryItem(name: "version", value: String(version)),
        URLQueryItem(name: "digest", value: digest),
        URLQueryItem(name: "bytes", value: String(bytes)),
      ], maximumBytes: max(bytes, 65_536)
    )
    let mime = contentType.split(separator: ";", maxSplits: 1).first?
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard response.value(forHTTPHeaderField: "X-Office-File-Revision") == String(version),
      response.value(forHTTPHeaderField: "X-Office-File-Digest") == digest,
      response.mimeType == mime,
      Self.contentLength(response) == bytes, data.count == bytes,
      validateOwner(response), ProtectedDocumentStore.digest(data) == digest
    else {
      throw DocumentConsumerError.contentChanged
    }
    return data
  }

  private static func matchesResult(_ response: HTTPURLResponse, result: ConversationResultReference) -> Bool {
    let parts = response.value(forHTTPHeaderField: "Content-Disposition")?.split(separator: ";") ?? []
    let disposition = parts.first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let prefix = "filename*=UTF-8''"
    let suggested = parts.dropFirst().map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { $0.hasPrefix(prefix) }?.dropFirst(prefix.count).removingPercentEncoding
    let filename = response.value(forHTTPHeaderField: "X-Office-Result-Filename")?.removingPercentEncoding
    return disposition == "attachment" && filename?.utf8.elementsEqual(result.filename.utf8) == true
      && suggested?.utf8.elementsEqual(result.leafFilename.utf8) == true
      && response.value(forHTTPHeaderField: "X-Office-Result-Reference") == result.referenceID
      && response.value(forHTTPHeaderField: "X-Office-Result-Version") == String(result.version)
      && response.value(forHTTPHeaderField: "X-Office-Result-Digest") == result.digest
  }

  func previewStatus(id: String) async throws -> DocumentPreviewManifest {
    let path = "/api/mobile/v1/files/previews/\(try Self.pathSegment(id))"
    let (data, _) = try await request(path: path)
    return try decoder.decode(DocumentPreviewManifest.self, from: data)
  }

  func previewPage(path: String, previewID: String, page: Int) async throws -> Data {
    let segments = path.split(separator: "/", omittingEmptySubsequences: true)
    guard segments.count == 8,
      segments[0] == "api", segments[1] == "mobile", segments[2] == "v1",
      segments[3] == "files", segments[4] == "previews",
      segments[5].removingPercentEncoding == previewID,
      segments[6] == "pages", Int(segments[7]) == page, page > 0,
      !path.contains("?"), !path.contains("#")
    else {
      throw DocumentConsumerError.unsafeURL
    }
    let (data, response) = try await request(path: path, maximumBytes: 20 * 1024 * 1024)
    let pngSignature = Data([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    guard response.mimeType == "image/png", data.count <= 20 * 1024 * 1024,
      data.starts(with: pngSignature)
    else {
      throw DocumentConsumerError.unexpectedContentType
    }
    return data
  }

  private func request(path: String, query: [URLQueryItem] = [], maximumBytes: Int? = nil) async throws -> (
    Data, HTTPURLResponse
  ) {
    guard let scheme = baseURL.scheme, let host = baseURL.host,
      scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(host)),
      var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
    else {
      throw APIClientError.invalidBaseURL
    }
    components.percentEncodedPath = path
    components.queryItems = query.isEmpty ? nil : query
    guard let url = components.url else { throw APIClientError.invalidBaseURL }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue(
      "Bearer \(try await tokens.validAccessToken())", forHTTPHeaderField: "Authorization")
    request.setValue(organisationID, forHTTPHeaderField: "X-Office-Organisation")
    let (data, response) = try await responseData(for: request, maximumBytes: maximumBytes)
    guard response.url?.scheme == url.scheme, response.url?.host == url.host,
      response.url?.port == url.port
    else { throw APIClientError.unexpectedResponseOrigin }
    guard (200..<300).contains(response.statusCode) else {
      throw APIClientError.http(status: response.statusCode)
    }
    guard let echoedOrganisation = response.value(forHTTPHeaderField: "X-Office-Organisation") else {
      throw APIClientError.organisationResponseMissing
    }
    guard echoedOrganisation == organisationID else {
      throw APIClientError.organisationMismatch(expected: organisationID, received: echoedOrganisation)
    }
    guard data.count <= ProtectedDocumentStore.maximumFileBytes else {
      throw DocumentConsumerError.responseTooLarge
    }
    return (data, response)
  }

  private func responseData(for request: URLRequest, maximumBytes: Int?) async throws -> (Data, HTTPURLResponse) {
    guard let maximumBytes else { return try await transport.data(for: request) }
    var identityRequest = request
    identityRequest.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    do { return try await transport.data(for: identityRequest, maximumBytes: maximumBytes) }
    catch HTTPResponseSizeError.limitExceeded { throw DocumentConsumerError.responseTooLarge }
  }

  private static func pathSegment(_ value: String) throws -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    guard !value.isEmpty, let result = value.addingPercentEncoding(withAllowedCharacters: allowed)
    else {
      throw DocumentConsumerError.unsafeURL
    }
    return result
  }

  private static func contentLength(_ response: HTTPURLResponse) -> Int? {
    response.value(forHTTPHeaderField: "Content-Length").flatMap(Int.init)
  }
}

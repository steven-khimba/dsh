import Foundation

enum APIAuthentication: Equatable, Sendable {
  case none
  case bearer(String)
}

enum JSONMutationMethod: String, Sendable {
  case post = "POST"
  case put = "PUT"
  case patch = "PATCH"
  case delete = "DELETE"
}

struct NativeAPIErrorEnvelope: Decodable, Equatable, Sendable {
  let code: String
  let message: String
  let requestId: String
  let retryable: Bool
  let current: JSONValue?
  let details: JSONValue?

  init(
    code: String,
    message: String,
    requestId: String,
    retryable: Bool,
    current: JSONValue? = nil,
    details: JSONValue? = nil
  ) {
    self.code = code
    self.message = message
    self.requestId = requestId
    self.retryable = retryable
    self.current = current
    self.details = details
  }
}

enum APIClientError: Error, Equatable, Sendable {
  case invalidBaseURL
  case invalidResponse
  case invalidResponseBody
  case unexpectedResponseOrigin
  case server(status: Int, error: NativeAPIErrorEnvelope)
  case http(status: Int)
  case organisationResponseMissing
  case organisationMismatch(expected: String, received: String)
}

actor APIClient {
  private let baseURL: URL
  private let transport: any HTTPTransport
  private let configuredStreamTransport: URLSessionHTTPTransport?
  private(set) lazy var streamTransport = configuredStreamTransport ?? URLSessionHTTPTransport()
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  init(
    baseURL: URL,
    transport: any HTTPTransport = URLSessionHTTPTransport(),
    streamTransport: URLSessionHTTPTransport? = nil
  ) {
    self.baseURL = baseURL
    self.transport = transport
    configuredStreamTransport = streamTransport
    encoder = JSONEncoder()
    decoder = JSONDecoder()
  }
}

extension APIClient {
  func conversationStream(
    pathSegments: [String], token: String, organisationId: String, queryItems: [URLQueryItem] = []
  ) async throws -> URLSession.AsyncBytes {
    let path = try Self.percentEncodedPath(segments: pathSegments)
    var request = URLRequest(url: try endpoint(path: "", percentEncodedPath: path, queryItems: queryItems))
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue(organisationId, forHTTPHeaderField: "X-Office-Organisation")
    request.setValue("1", forHTTPHeaderField: "X-Reagent-Activity")
    let (bytes, response) = try await streamTransport.openEventStream(for: request)
    do {
      try validateOrigin(of: response, matches: request)
      if response.statusCode == 409 ||
        (response.statusCode == 400 && queryItems.contains(URLQueryItem(name: "controls", value: "1"))) {
        try validateOrganisation(response, expected: organisationId)
        try await validateStreamRejection(response, bytes: bytes)
      }
      guard response.statusCode == 200 else { throw APIClientError.http(status: response.statusCode) }
      try validateOrganisation(response, expected: organisationId)
      guard response.mimeType == "text/event-stream" else { throw APIClientError.invalidResponse }
      return bytes
    } catch {
      bytes.task.cancel()
      throw error
    }
  }

  private func validateStreamRejection(_ response: HTTPURLResponse, bytes: URLSession.AsyncBytes) async throws {
    let maximumErrorBytes = 16 * 1024
    guard response.expectedContentLength <= maximumErrorBytes else { throw APIClientError.invalidResponse }
    var body = Data()
    for try await byte in bytes {
      guard body.count < maximumErrorBytes else { throw APIClientError.invalidResponse }
      try Task.checkCancellation()
      body.append(byte)
    }
    try validateStatus(of: response, data: body)
  }

  func googleAuthorizationURL(state: String, challenge: String, invite: String?) throws -> URL {
    let url = try endpoint(path: "/auth/native/google")
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      throw APIClientError.invalidBaseURL
    }
    components.queryItems = [
      URLQueryItem(name: "state", value: state),
      URLQueryItem(name: "code_challenge", value: challenge),
    ]
    if let invite { components.queryItems?.append(URLQueryItem(name: "invite", value: invite)) }
    guard let result = components.url else { throw APIClientError.invalidBaseURL }
    return result
  }

  func get<Response: Decodable & Sendable>(
    path: String,
    queryItems: [URLQueryItem] = [],
    authentication: APIAuthentication,
    organisationId: String?
  ) async throws -> Response {
    try await send(
      path: path,
      queryItems: queryItems,
      method: "GET",
      body: nil,
      authentication: authentication,
      organisationId: organisationId
    )
  }

  func get<Response: Decodable & Sendable>(
    pathSegments: [String],
    queryItems: [URLQueryItem] = [],
    authentication: APIAuthentication,
    organisationId: String?,
    includesConversationActivity: Bool = false
  ) async throws -> Response {
    try await send(
      path: "/",
      percentEncodedPath: try Self.percentEncodedPath(segments: pathSegments),
      queryItems: queryItems,
      method: "GET",
      body: nil,
      authentication: authentication,
      organisationId: organisationId,
      includesConversationActivity: includesConversationActivity
    )
  }

  func post<Body: Encodable & Sendable, Response: Decodable & Sendable>(
    path: String,
    body: Body,
    authentication: APIAuthentication,
    organisationId: String?,
    expectedResponseOrganisationId: String? = nil,
    idempotencyKey: String? = nil
  ) async throws -> Response {
    try await send(
      path: path,
      queryItems: [],
      method: "POST",
      body: try encoder.encode(body),
      authentication: authentication,
      organisationId: organisationId,
      expectedResponseOrganisationId: expectedResponseOrganisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func patch<Body: Encodable & Sendable, Response: Decodable & Sendable>(
    path: String,
    body: Body,
    authentication: APIAuthentication,
    organisationId: String?,
    idempotencyKey: String? = nil
  ) async throws -> Response {
    try await send(
      path: path,
      queryItems: [],
      method: "PATCH",
      body: try encoder.encode(body),
      authentication: authentication,
      organisationId: organisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func delete<Body: Encodable & Sendable, Response: Decodable & Sendable>(
    path: String,
    body: Body,
    authentication: APIAuthentication,
    organisationId: String?,
    idempotencyKey: String? = nil
  ) async throws -> Response {
    try await send(
      path: path,
      queryItems: [],
      method: "DELETE",
      body: try encoder.encode(body),
      authentication: authentication,
      organisationId: organisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func delete<Body: Encodable & Sendable>(
    path: String,
    body: Body,
    authentication: APIAuthentication,
    organisationId: String?,
    idempotencyKey: String? = nil
  ) async throws {
    let _: EmptyResponse = try await send(
      path: path,
      queryItems: [],
      method: "DELETE",
      body: try encoder.encode(body),
      authentication: authentication,
      organisationId: organisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func delete(
    path: String,
    authentication: APIAuthentication,
    organisationId: String?
  ) async throws {
    let _: EmptyResponse = try await send(
      path: path,
      queryItems: [],
      method: "DELETE",
      body: nil,
      authentication: authentication,
      organisationId: organisationId
    )
  }

  func delete(
    pathSegments: [String],
    authentication: APIAuthentication,
    organisationId: String?
  ) async throws {
    let _: EmptyResponse = try await send(
      path: "/",
      percentEncodedPath: try Self.percentEncodedPath(segments: pathSegments),
      queryItems: [],
      method: "DELETE",
      body: nil,
      authentication: authentication,
      organisationId: organisationId
    )
  }

  func sendJSON<Response: Decodable & Sendable>(
    path: String,
    queryItems: [URLQueryItem] = [],
    method: JSONMutationMethod,
    jsonBody: Data,
    authentication: APIAuthentication,
    organisationId: String?,
    expectedResponseOrganisationId: String? = nil,
    idempotencyKey: String? = nil
  ) async throws -> Response {
    try await send(
      path: path,
      queryItems: queryItems,
      method: method.rawValue,
      body: jsonBody,
      authentication: authentication,
      organisationId: organisationId,
      expectedResponseOrganisationId: expectedResponseOrganisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func sendJSON<Response: Decodable & Sendable>(
    pathSegments: [String],
    method: JSONMutationMethod,
    jsonBody: Data,
    authentication: APIAuthentication,
    organisationId: String?,
    expectedResponseOrganisationId: String? = nil,
    idempotencyKey: String? = nil
  ) async throws -> Response {
    try await send(
      path: "/",
      percentEncodedPath: try Self.percentEncodedPath(segments: pathSegments),
      queryItems: [],
      method: method.rawValue,
      body: jsonBody,
      authentication: authentication,
      organisationId: organisationId,
      expectedResponseOrganisationId: expectedResponseOrganisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func sendJSON(
    path: String,
    method: JSONMutationMethod,
    jsonBody: Data,
    authentication: APIAuthentication,
    organisationId: String?,
    expectedResponseOrganisationId: String? = nil,
    idempotencyKey: String? = nil
  ) async throws {
    let _: EmptyResponse = try await send(
      path: path,
      queryItems: [],
      method: method.rawValue,
      body: jsonBody,
      authentication: authentication,
      organisationId: organisationId,
      expectedResponseOrganisationId: expectedResponseOrganisationId,
      idempotencyKey: idempotencyKey
    )
  }

  func sendJSON(
    pathSegments: [String],
    method: JSONMutationMethod,
    jsonBody: Data,
    authentication: APIAuthentication,
    organisationId: String?,
    expectedResponseOrganisationId: String? = nil,
    idempotencyKey: String? = nil
  ) async throws {
    let _: EmptyResponse = try await send(
      path: "/",
      percentEncodedPath: try Self.percentEncodedPath(segments: pathSegments),
      queryItems: [],
      method: method.rawValue,
      body: jsonBody,
      authentication: authentication,
      organisationId: organisationId,
      expectedResponseOrganisationId: expectedResponseOrganisationId,
      idempotencyKey: idempotencyKey
    )
  }
}

extension APIClient {
  /// JSON responses are capped while streaming (the document-download paths
  /// keep their own larger per-endpoint limits) so a faulty peer cannot
  /// exhaust memory with an unbounded body.
  static let maximumJSONResponseBytes = 8 * 1024 * 1024

  private func send<Response: Decodable & Sendable>(
    path: String,
    percentEncodedPath: String? = nil,
    queryItems: [URLQueryItem],
    method: String,
    body: Data?,
    authentication: APIAuthentication,
    organisationId: String?,
    expectedResponseOrganisationId: String? = nil,
    idempotencyKey: String? = nil,
    includesConversationActivity: Bool = false,
    maximumResponseBytes: Int = APIClient.maximumJSONResponseBytes
  ) async throws -> Response {
    var request = try makeRequest(
      path: path,
      percentEncodedPath: percentEncodedPath,
      queryItems: queryItems,
      method: method,
      body: body,
      authentication: authentication,
      organisationId: organisationId,
      idempotencyKey: idempotencyKey
    )
    if includesConversationActivity {
      request.setValue("1", forHTTPHeaderField: "X-Reagent-Activity")
    }
    let (data, response): (Data, HTTPURLResponse)
    do {
      (data, response) = try await transport.data(for: request, maximumBytes: maximumResponseBytes)
    } catch is HTTPResponseSizeError {
      throw APIClientError.invalidResponseBody
    }
    try validateOrigin(of: response, matches: request)
    try validateStatus(of: response, data: data)
    try validateOrganisation(
      response,
      expected: expectedResponseOrganisationId ?? organisationId
    )
    return try decodeResponse(data)
  }

  private func makeRequest(
    path: String,
    percentEncodedPath: String?,
    queryItems: [URLQueryItem],
    method: String,
    body: Data?,
    authentication: APIAuthentication,
    organisationId: String?,
    idempotencyKey: String?
  ) throws -> URLRequest {
    var request = URLRequest(
      url: try endpoint(
        path: path,
        percentEncodedPath: percentEncodedPath,
        queryItems: queryItems
      )
    )
    request.httpMethod = method
    request.httpBody = body
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if body != nil {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    if case .bearer(let token) = authentication {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    if let organisationId {
      request.setValue(organisationId, forHTTPHeaderField: "X-Office-Organisation")
    }
    if let idempotencyKey {
      request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
    }
    return request
  }

  private func validateOrigin(of response: HTTPURLResponse, matches request: URLRequest) throws {
    guard response.url?.scheme == request.url?.scheme,
          response.url?.host == request.url?.host,
          response.url?.port == request.url?.port else {
      throw APIClientError.unexpectedResponseOrigin
    }
  }

  private func validateStatus(of response: HTTPURLResponse, data: Data) throws {
    guard (200..<300).contains(response.statusCode) else {
      if let error = try? decoder.decode(NativeAPIErrorEnvelope.self, from: data) {
        throw APIClientError.server(status: response.statusCode, error: error)
      }
      throw APIClientError.http(status: response.statusCode)
    }
  }

  private func validateOrganisation(_ response: HTTPURLResponse, expected: String?) throws {
    guard let expected else { return }
    guard let echoed = response.value(forHTTPHeaderField: "X-Office-Organisation") else {
      throw APIClientError.organisationResponseMissing
    }
    guard echoed == expected else {
      throw APIClientError.organisationMismatch(expected: expected, received: echoed)
    }
  }

  private func decodeResponse<Response: Decodable & Sendable>(_ data: Data) throws -> Response {
    if Response.self == EmptyResponse.self {
      guard let response = EmptyResponse() as? Response else {
        throw APIClientError.invalidResponseBody
      }
      return response
    }
    do {
      return try decoder.decode(Response.self, from: data)
    } catch {
      throw APIClientError.invalidResponseBody
    }
  }

  func endpoint(
    path: String,
    percentEncodedPath: String? = nil,
    queryItems: [URLQueryItem] = []
  ) throws -> URL {
    guard let scheme = baseURL.scheme,
          let host = baseURL.host,
          scheme == "https" || (scheme == "http" && Self.isLoopback(host)),
          baseURL.user == nil,
          baseURL.password == nil,
          var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
      throw APIClientError.invalidBaseURL
    }
    if let percentEncodedPath {
      components.percentEncodedPath = percentEncodedPath
    } else {
      components.path = path.hasPrefix("/") ? path : "/\(path)"
    }
    components.queryItems = queryItems.isEmpty ? nil : queryItems
    // URLSearchParams at the gateway reads a bare plus as a space.
    components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    components.fragment = nil
    guard let url = components.url else { throw APIClientError.invalidBaseURL }
    return url
  }

  private static func isLoopback(_ host: String) -> Bool {
    host == "localhost" || host == "127.0.0.1" || host == "::1"
  }

  private static func percentEncodedPath(segments: [String]) throws -> String {
    guard !segments.isEmpty, segments.allSatisfy({ !$0.isEmpty }) else {
      throw APIClientError.invalidBaseURL
    }
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    let encoded = try segments.map { segment in
      guard let value = segment.addingPercentEncoding(withAllowedCharacters: allowed) else {
        throw APIClientError.invalidBaseURL
      }
      return value
    }
    return "/" + encoded.joined(separator: "/")
  }
}

private struct EmptyResponse: Decodable, Sendable {}

import Foundation

enum HTTPResponseSizeError: Error { case limitExceeded }

protocol HTTPTransport: Sendable {
  func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse)
  func data(for request: URLRequest, maximumBytes: Int) async throws -> (Data, HTTPURLResponse)
}

extension HTTPTransport {
  func data(for request: URLRequest, maximumBytes: Int) async throws -> (Data, HTTPURLResponse) {
    let result = try await data(for: request)
    guard result.0.count <= maximumBytes else { throw HTTPResponseSizeError.limitExceeded }
    return result
  }
}

struct URLSessionHTTPTransport: HTTPTransport {
  private let session: URLSession

  init(protocolClasses: [AnyClass]? = nil) {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.httpCookieAcceptPolicy = .never
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    if let protocolClasses { configuration.protocolClasses = protocolClasses }
    session = URLSession(
      configuration: configuration,
      delegate: NoRedirectURLSessionDelegate(),
      delegateQueue: nil
    )
  }

  func openEventStream(for request: URLRequest) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
    let (bytes, response) = try await session.bytes(for: request)
    guard let response = response as? HTTPURLResponse else {
      bytes.task.cancel()
      throw APIClientError.invalidResponse
    }
    return (bytes, response)
  }

  func openWebSocket(for request: URLRequest) -> URLSessionWebSocketTask {
    let socket = session.webSocketTask(with: request)
    socket.maximumMessageSize = 512 * 1024
    socket.resume()
    return socket
  }

  func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let (data, response) = try await session.data(for: request)
    guard let httpResponse = response as? HTTPURLResponse else {
      throw APIClientError.invalidResponse
    }
    return (data, httpResponse)
  }

  func data(for request: URLRequest, maximumBytes: Int) async throws -> (Data, HTTPURLResponse) {
    let (bytes, response) = try await openEventStream(for: request)
    defer { bytes.task.cancel() }
    guard response.expectedContentLength <= maximumBytes else { throw HTTPResponseSizeError.limitExceeded }
    var data = Data()
    if response.expectedContentLength > 0 { data.reserveCapacity(Int(response.expectedContentLength)) }
    for try await byte in bytes {
      guard data.count < maximumBytes else { throw HTTPResponseSizeError.limitExceeded }
      if data.count.isMultiple(of: 65_536) { try Task.checkCancellation() }
      data.append(byte)
    }
    return (data, response)
  }
}

private final class NoRedirectURLSessionDelegate: NSObject, URLSessionTaskDelegate,
  @unchecked Sendable {
  func urlSession(
    _: URLSession,
    task _: URLSessionTask,
    willPerformHTTPRedirection _: HTTPURLResponse,
    newRequest _: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  /// Server-trust challenges for DSH origins must pass both system
  /// validation and SPKI pinning; all other hosts keep default handling.
  func urlSession(
    _: URLSession,
    task _: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let protectionSpace = challenge.protectionSpace
    guard protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = protectionSpace.serverTrust,
      TLSPinningPolicy.isPinnedHost(protectionSpace.host)
    else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, protectionSpace.host as CFString))
    var trustError: CFError?
    let systemValid = SecTrustEvaluateWithError(trust, &trustError)
    let pinned = TLSPinningPolicy.matches(chainPins: TLSPinningPolicy.chainPins(trust))
    completionHandler(
      systemValid && pinned ? .useCredential : .cancelAuthenticationChallenge,
      systemValid && pinned ? URLCredential(trust: trust) : nil
    )
  }
}

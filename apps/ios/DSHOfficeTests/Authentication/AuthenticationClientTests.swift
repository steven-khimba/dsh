@testable import DSHOffice
import Foundation
import XCTest

@MainActor
final class AuthenticationClientTests: XCTestCase {
    func testGoogleSignInBindsCallbackStateAndPKCE() async throws {
        let store = MemoryNativeSessionStore(session: nil)
        let response = #"{"accessToken":"access","refreshToken":"refresh","accessExpiresAt":2000,"#
            + #""refreshExpiresAt":9000,"deviceId":"device"}"#
        let responseBody = Data(response.utf8)
        let transport = ScriptedHTTPTransport(steps: [
            .success(status: 200, headers: [:], body: responseBody),
        ])
        let authorizer = EchoGoogleAuthorizer()
        let client = try AuthenticationClient(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport),
            store: store,
            authorizer: authorizer,
            callbackURL: XCTUnwrap(URL(string: "https://office.example/ios/auth/callback"))
        )

        _ = try await client.signIn(invite: "invite-token")
        let authorizationURL = try XCTUnwrap(authorizer.authorizationURL)
        let authorizationItems = try XCTUnwrap(
            URLComponents(url: authorizationURL, resolvingAgainstBaseURL: false)?.queryItems
        )
        let authorizationValues = Dictionary(uniqueKeysWithValues: authorizationItems.map {
            ($0.name, $0.value ?? "")
        })
        XCTAssertEqual(authorizationValues["state"]?.count, 43)
        XCTAssertEqual(authorizationValues["code_challenge"]?.count, 43)
        XCTAssertEqual(authorizationValues["invite"], "invite-token")

        let tokenRequests = await transport.recordedRequests()
        let tokenRequest = try XCTUnwrap(tokenRequests.first)
        let tokenBody = try XCTUnwrap(tokenRequest.httpBody)
        let tokenValues = try XCTUnwrap(
            JSONSerialization.jsonObject(with: tokenBody) as? [String: String]
        )
        XCTAssertEqual(tokenValues["code"], "authorization-code")
        let verifier = try XCTUnwrap(tokenValues["codeVerifier"])
        XCTAssertEqual(PKCE.challenge(for: verifier), authorizationValues["code_challenge"])
    }

    func testRefreshPersistsAndReusesRequestIdentityAfterLostResponse() async throws {
        let store = MemoryNativeSessionStore(session: NativeSession(
            accessToken: "expired-access",
            refreshToken: "refresh-one",
            accessExpiresAt: 100,
            refreshExpiresAt: 10000,
            deviceId: "device-one",
            pendingRefreshRequestId: nil
        ))
        let response = #"{"accessToken":"access-two","refreshToken":"refresh-two","accessExpiresAt":2000,"#
            + #""refreshExpiresAt":9000,"deviceId":"device-one"}"#
        let responseBody = Data(response.utf8)
        let transport = ScriptedHTTPTransport(steps: [
            .failure(.lostResponse),
            .success(status: 200, headers: [:], body: responseBody),
        ])
        let client = try AuthenticationClient(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport),
            store: store,
            authorizer: StubGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://office.example/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) },
            requestId: { "ABCDEF00-1111-2222-3333-444444444444" }
        )

        do {
            _ = try await client.refresh()
            XCTFail("Expected the first refresh response to be lost")
        } catch let error as TestFailure {
            XCTAssertEqual(error, .lostResponse)
        }
        XCTAssertEqual(
            try store.load()?.pendingRefreshRequestId,
            "abcdef00-1111-2222-3333-444444444444"
        )

        let refreshed = try await client.refresh()
        XCTAssertEqual(refreshed.accessToken, "access-two")
        XCTAssertNil(try store.load()?.pendingRefreshRequestId)

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 2)
        let firstBody = try XCTUnwrap(requests[0].httpBody)
        let secondBody = try XCTUnwrap(requests[1].httpBody)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: firstBody) as? [String: String])
        let retryJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: secondBody) as? [String: String])
        XCTAssertEqual(json, retryJSON)
        XCTAssertEqual(json["requestId"], "abcdef00-1111-2222-3333-444444444444")
        XCTAssertEqual(json["refreshToken"], "refresh-one")
    }

    func testLogoutClearsLocalSessionWhenRemoteRevocationFails() async throws {
        let store = MemoryNativeSessionStore(session: NativeSession(
            accessToken: "access",
            refreshToken: "refresh",
            accessExpiresAt: 2000,
            refreshExpiresAt: 9000,
            deviceId: "device",
            pendingRefreshRequestId: nil
        ))
        let transport = ScriptedHTTPTransport(steps: [.failure(.lostResponse)])
        let client = try AuthenticationClient(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport),
            store: store,
            authorizer: StubGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://office.example/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) }
        )

        do {
            try await client.logout()
            XCTFail("Expected remote revocation to fail")
        } catch let error as TestFailure {
            XCTAssertEqual(error, .lostResponse)
        }
        XCTAssertNil(try store.load())
    }

    func testLogoutDeletesCorruptLocalSessionBeforeReturningLoadError() async throws {
        let store = ThrowingLoadSessionStore()
        let client = try AuthenticationClient(
            api: APIClient(
                baseURL: XCTUnwrap(URL(string: "https://office.example")),
                transport: ScriptedHTTPTransport(steps: [])
            ),
            store: store,
            authorizer: StubGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://office.example/ios/auth/callback"))
        )

        do {
            try await client.logout()
            XCTFail("Expected corrupt Keychain data to be reported")
        } catch let error as NativeSessionStoreError {
            XCTAssertEqual(error, .invalidData)
        }
        XCTAssertTrue(store.wasDeleted())
    }

    func testConcurrentRefreshUsesOneNetworkRequest() async throws {
        let store = MemoryNativeSessionStore(session: NativeSession(
            accessToken: "expired",
            refreshToken: "refresh",
            accessExpiresAt: 100,
            refreshExpiresAt: 9000,
            deviceId: "device",
            pendingRefreshRequestId: nil
        ))
        let transport = GatedRefreshTransport()
        let client = try AuthenticationClient(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport),
            store: store,
            authorizer: StubGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://office.example/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) }
        )

        let first = Task { try await client.refresh() }
        await transport.waitUntilRefreshStarted()
        // The second caller loads the (still expired) session, then joins the
        // in-flight shared refresh instead of starting another request.
        let second = Task { try await client.validAccessToken() }
        await store.waitUntilLoadCount(2)
        for _ in 0..<100 {
            await Task.yield()
            if await transport.requestCount() > 1 { break }
        }
        await transport.completeRefresh()
        let refreshed = try await first.value
        let secondToken = try await second.value
        XCTAssertEqual(refreshed.accessToken, "new-access")
        XCTAssertEqual(secondToken, "new-access")
        let finalRequestCount = await transport.requestCount()
        XCTAssertEqual(finalRequestCount, 1)
        XCTAssertEqual(try store.load()?.accessToken, "new-access")
    }

    func testLogoutPreventsLateRefreshFromRestoringCredentials() async throws {
        let store = MemoryNativeSessionStore(session: NativeSession(
            accessToken: "expired",
            refreshToken: "refresh",
            accessExpiresAt: 100,
            refreshExpiresAt: 9000,
            deviceId: "device",
            pendingRefreshRequestId: nil
        ))
        let transport = GatedRefreshTransport()
        let client = try AuthenticationClient(
            api: APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport),
            store: store,
            authorizer: StubGoogleAuthorizer(),
            callbackURL: XCTUnwrap(URL(string: "https://office.example/ios/auth/callback")),
            now: { Date(timeIntervalSince1970: 500) }
        )

        let refresh = Task { try await client.refresh() }
        await transport.waitUntilRefreshStarted()
        try await client.logout()
        await transport.completeRefresh()
        do {
            _ = try await refresh.value
            XCTFail("Expected the refresh to be fenced after logout")
        } catch let error as AuthenticationError {
            XCTAssertEqual(error, .superseded)
        }
        XCTAssertNil(try store.load())
    }

    func testPKCEUsesTheStandardS256Transformation() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        XCTAssertEqual(
            PKCE.challenge(for: verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        )
    }
}

private enum TestFailure: Error, Equatable {
    case lostResponse
}

@MainActor
private final class StubGoogleAuthorizer: GoogleAuthorizing {
    func authorize(url _: URL, callbackURL _: URL) async throws -> URL {
        throw TestFailure.lostResponse
    }
}

@MainActor
private final class EchoGoogleAuthorizer: GoogleAuthorizing {
    private(set) var authorizationURL: URL?

    func authorize(url: URL, callbackURL: URL) async throws -> URL {
        authorizationURL = url
        let state = try XCTUnwrap(
            URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "state" })?.value
        )
        var components = try XCTUnwrap(
            URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)
        )
        components.queryItems = [
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code", value: "authorization-code"),
        ]
        return try XCTUnwrap(components.url)
    }
}

private final class MemoryNativeSessionStore: NativeSessionStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var session: NativeSession?
    private var loadCount = 0
    private var loadWaiters: [(threshold: Int, continuation: CheckedContinuation<Void, Never>)] = []

    init(session: NativeSession?) {
        self.session = session
    }

    func load() throws -> NativeSession? {
        let waiters = lock.withLock { () -> [(threshold: Int, continuation: CheckedContinuation<Void, Never>)] in
            loadCount += 1
            let ready = loadWaiters.filter { $0.threshold <= loadCount }
            loadWaiters.removeAll { $0.threshold <= loadCount }
            return ready
        }
        waiters.forEach { $0.continuation.resume(returning: ()) }
        return lock.withLock { session }
    }

    func waitUntilLoadCount(_ threshold: Int) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let alreadyLoaded = lock.withLock { () -> Bool in
                if loadCount >= threshold { return true }
                loadWaiters.append((threshold: threshold, continuation: continuation))
                return false
            }
            if alreadyLoaded { continuation.resume(returning: ()) }
        }
    }

    func save(_ session: NativeSession) throws {
        lock.withLock { self.session = session }
    }

    func delete() throws {
        lock.withLock { session = nil }
    }
}

private final class ThrowingLoadSessionStore: NativeSessionStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var deleted = false

    func load() throws -> NativeSession? {
        throw NativeSessionStoreError.invalidData
    }

    func save(_: NativeSession) throws {}
    func delete() throws {
        lock.withLock { deleted = true }
    }

    func wasDeleted() -> Bool {
        lock.withLock { deleted }
    }
}

private actor ScriptedHTTPTransport: HTTPTransport {
    enum Step {
        case success(status: Int, headers: [String: String], body: Data)
        case failure(TestFailure)
    }

    private var steps: [Step]
    private var requests: [URLRequest] = []

    init(steps: [Step]) {
        self.steps = steps
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        switch steps.removeFirst() {
        case let .failure(error):
            throw error
        case let .success(status, headers, body):
            let url = try XCTUnwrap(request.url)
            let response = try XCTUnwrap(
                HTTPURLResponse(
                    url: url,
                    statusCode: status,
                    httpVersion: "HTTP/2",
                    headerFields: headers
                )
            )
            return (body, response)
        }
    }

    func recordedRequests() -> [URLRequest] {
        requests
    }
}

private actor GatedRefreshTransport: HTTPTransport {
    private var refreshStarted = false
    private var refreshCount = 0
    private var released = false
    private var startWaiter: CheckedContinuation<Void, Never>?
    private var refreshWaiter: CheckedContinuation<Void, Never>?

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if request.url?.path == "/auth/native/refresh" {
            refreshCount += 1
            if released { return try tokenResponse(for: request) }
            refreshStarted = true
            startWaiter?.resume()
            startWaiter = nil
            await withCheckedContinuation { refreshWaiter = $0 }
            return try tokenResponse(for: request)
        }
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(
            HTTPURLResponse(
                url: url,
                statusCode: 204,
                httpVersion: "HTTP/2",
                headerFields: [:]
            )
        )
        return (Data(), response)
    }

    func waitUntilRefreshStarted() async {
        if refreshStarted { return }
        await withCheckedContinuation { startWaiter = $0 }
    }

    func completeRefresh() {
        released = true
        refreshWaiter?.resume()
        refreshWaiter = nil
    }

    func requestCount() -> Int {
        refreshCount
    }
}

private func tokenResponse(for request: URLRequest) throws -> (Data, HTTPURLResponse) {
    let data = try XCTUnwrap(
        (#"{"accessToken":"new-access","refreshToken":"new-refresh","accessExpiresAt":2000,"#
            + #""refreshExpiresAt":9000,"deviceId":"device"}"#)
            .data(using: .utf8)
    )
    let url = try XCTUnwrap(request.url)
    let response = try XCTUnwrap(
        HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/2",
            headerFields: [:]
        )
    )
    return (data, response)
}

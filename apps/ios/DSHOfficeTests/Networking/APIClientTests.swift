@testable import DSHOffice
import Foundation
import XCTest

final class APIClientTests: XCTestCase {
    func testScopedRequestRequiresMatchingOrganisationEcho() async throws {
        let transport = try SingleResponseTransport(
            status: 200,
            headers: ["X-Office-Organisation": "org-other"],
            body: XCTUnwrap(#"{"value":"ok"}"#.data(using: .utf8))
        )
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)

        do {
            let _: ValueResponse = try await api.get(
                path: "/api/mobile/v1/today",
                authentication: .bearer("access"),
                organisationId: "org-one"
            )
            XCTFail("Expected organisation mismatch")
        } catch let error as APIClientError {
            XCTAssertEqual(error, .organisationMismatch(expected: "org-one", received: "org-other"))
        }
        let capturedRequest = await transport.request()
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Organisation"), "org-one")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access")
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
    }

    func testNativeErrorEnvelopeIsPreserved() async throws {
        let transport = try SingleResponseTransport(
            status: 409,
            headers: [:],
            body: XCTUnwrap(
                #"{"code":"revision_conflict","message":"Reload this record.","requestId":"req-1","retryable":false}"#
                    .data(using: .utf8)
            )
        )
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)

        do {
            let _: ValueResponse = try await api.get(
                path: "/api/mobile/v1/profile",
                authentication: .bearer("access"),
                organisationId: nil
            )
            XCTFail("Expected server error")
        } catch let error as APIClientError {
            XCTAssertEqual(error, .server(
                status: 409,
                error: NativeAPIErrorEnvelope(
                    code: "revision_conflict",
                    message: "Reload this record.",
                    requestId: "req-1",
                    retryable: false
                )
            ))
        }
    }

    func testOrganisationSwitchValidatesEchoWithoutSendingOldScope() async throws {
        let transport = try SingleResponseTransport(
            status: 200,
            headers: ["X-Office-Organisation": "org-new"],
            body: XCTUnwrap(#"{"value":"ok"}"#.data(using: .utf8))
        )
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)

        let response: ValueResponse = try await api.post(
            path: "/api/mobile/v1/organisation",
            body: OrganisationRequest(organisationId: "org-new"),
            authentication: .bearer("access"),
            organisationId: nil,
            expectedResponseOrganisationId: "org-new"
        )
        XCTAssertEqual(response.value, "ok")
        let capturedRequest = await transport.request()
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertNil(request.value(forHTTPHeaderField: "X-Office-Organisation"))
    }

    func testMutationCarriesIdempotencyKey() async throws {
        let transport = try SingleResponseTransport(
            status: 200,
            headers: ["X-Office-Organisation": "org-one"],
            body: XCTUnwrap(#"{"value":"ok"}"#.data(using: .utf8))
        )
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)

        let _: ValueResponse = try await api.patch(
            path: "/api/mobile/v1/todo/item-one",
            body: ValueResponse(value: "changed"),
            authentication: .bearer("access"),
            organisationId: "org-one",
            idempotencyKey: "operation-one"
        )
        let capturedRequest = await transport.request()
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "operation-one")
    }

    func testRawMutationEncodesDynamicPathSegmentExactlyOnce() async throws {
        let transport = try SingleResponseTransport(
            status: 200,
            headers: ["X-Office-Organisation": "org-one"],
            body: XCTUnwrap(#"{"value":"ok"}"#.data(using: .utf8))
        )
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let body = try XCTUnwrap(#"{"message":"Hello"}"#.data(using: .utf8))

        let _: ValueResponse = try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", "a/b%2Fc", "messages"],
            method: .post,
            jsonBody: body,
            authentication: .bearer("access"),
            organisationId: "org-one"
        )

        let capturedRequest = await transport.request()
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertEqual(
            request.url?.absoluteString,
            "https://office.example/api/mobile/v1/workspace/conversations/a%2Fb%252Fc/messages"
        )
        XCTAssertEqual(request.httpBody, body)
    }

    func testValuationActivityRegistrationUsesScopedStableIdentityAndHexToken() async throws {
        let transport = SingleResponseTransport(
            status: 200, headers: ["X-Office-Organisation": "org-one"], body: Data(#"{"status":"queued"}"#.utf8)
        )
        let api = try APIClient(baseURL: XCTUnwrap(URL(string: "https://office.example")), transport: transport)
        let repository = ValuationActivityRepository(api: api, tokens: ActivityTestTokens())
        let attributes = ValuationActivityAttributes(
            id: UUID(), scope: .init(userID: "person-one", organisationID: "org-one", workspaceID: "workspace-one"),
            conversationID: "valuation-one"
        )

        try await repository.register(attributes, pushToken: Data([0x00, 0xb7, 0x0e]))

        let capturedRequest = await transport.request()
        let request = try XCTUnwrap(capturedRequest)
        XCTAssertEqual(request.httpMethod, "PUT")
        XCTAssertEqual(request.url?.path, "/api/mobile/v1/workspace/valuations/valuation-one/live-activity")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Office-Organisation"), "org-one")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access")
        let json = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody))
        let body = try XCTUnwrap(json as? [String: String])
        XCTAssertEqual(body, [
            "activityId": attributes.id.uuidString, "expectedWorkspaceId": "workspace-one", "pushToken": "00b70e"
        ])
    }
}

private struct ActivityTestTokens: AccessTokenProviding {
    func validAccessToken() async throws -> String { "access" }
}

private struct ValueResponse: Codable {
    let value: String
}

private struct OrganisationRequest: Encodable {
    let organisationId: String
}

private actor SingleResponseTransport: HTTPTransport {
    let status: Int
    let headers: [String: String]
    let body: Data
    private var receivedRequest: URLRequest?

    init(status: Int, headers: [String: String], body: Data) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        receivedRequest = request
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

    func request() -> URLRequest? {
        receivedRequest
    }
}

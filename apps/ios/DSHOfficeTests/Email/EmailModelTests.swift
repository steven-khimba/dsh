@testable import DSHOffice
import Foundation
import XCTest

@MainActor
final class SharedEmailModelTests: XCTestCase {
    func testLoadsConfiguredSharedInboxAndPaginatesWithinMailbox() async {
        let service = SharedEmailFixture()
        let model = SharedEmailModel(service: service)
        await model.load()
        XCTAssertEqual(model.capability, .available)
        XCTAssertEqual(model.selectedMailboxId, "sales")
        XCTAssertEqual(model.messages.map(\.id), ["one"])
        await model.loadMore()
        XCTAssertEqual(model.messages.map(\.id), ["one", "two"])
        XCTAssertNil(model.nextCursor)
        let requests = await service.listRequests
        XCTAssertEqual(requests, [
            EmailListRequest(mailboxId: "sales", cursor: nil),
            EmailListRequest(mailboxId: "sales", cursor: "page-two"),
        ])
    }

    func testSwitchingMailboxResetsPaginationAndReaderBackReturnsToList() async {
        let service = SharedEmailFixture()
        let model = SharedEmailModel(service: service)
        await model.load()
        await model.open(model.messages[0])
        XCTAssertEqual(model.selectedMessage?.id, "one")
        model.closeMessage()
        XCTAssertNil(model.selectedMessage)
        XCTAssertEqual(model.messages.map(\.id), ["one"])
        await model.selectMailbox("lettings")
        XCTAssertEqual(model.selectedMailboxId, "lettings")
        XCTAssertEqual(model.messages.map(\.id), ["lettings-first"])
        XCTAssertNil(model.selectedMessage)
    }

    func testNoConfiguredMailboxDoesNotAttemptProviderAccess() async {
        let service = SharedEmailFixture(mailboxes: [])
        let model = SharedEmailModel(service: service)
        await model.load()
        XCTAssertEqual(model.capability, .notConfigured)
        let requests = await service.listRequests
        XCTAssertTrue(requests.isEmpty)
    }

    func testInitialInboxFailureLeavesRetryableState() async {
        let service = SharedEmailFixture(failure: .http(status: 503))
        let model = SharedEmailModel(service: service)
        await model.load()
        XCTAssertEqual(model.capability, .available)
        XCTAssertEqual(model.selectedMailboxId, "sales")
        XCTAssertNotNil(model.errorMessage)
        XCTAssertTrue(model.messages.isEmpty)
        XCTAssertFalse(model.loading)
    }

    func testReenteringWhileCancelledInitialRequestUnwindsRecoversInbox() async {
        let service = SharedEmailFixture(delayFirstDirectory: true)
        let model = SharedEmailModel(service: service)
        let oldLoad = Task { await model.load() }
        await service.waitForDirectoryRequest()

        oldLoad.cancel()
        await model.load()
        await service.finishDirectoryRequest()
        await oldLoad.value

        XCTAssertEqual(model.capability, .available)
        XCTAssertEqual(model.selectedMailboxId, "sales")
        XCTAssertEqual(model.messages.map(\.id), ["one"])
        XCTAssertFalse(model.loading)
        XCTAssertNil(model.errorMessage)
    }

    func testRefreshDiscardsLatePageFromSameMailbox() async {
        let service = SharedEmailFixture(delayPaging: true)
        let model = SharedEmailModel(service: service)
        await model.load()

        let paging = Task { await model.loadMore() }
        await service.waitForPageRequest()
        await model.refresh()
        await service.finishPage()
        await paging.value

        XCTAssertEqual(model.messages.map(\.id), ["one"])
        XCTAssertEqual(model.nextCursor, "page-two")
        XCTAssertFalse(model.loadingMore)
    }

    func testLateAuthenticationFailureDoesNotBlockNewMailbox() async {
        let service = SharedEmailFixture(delayPaging: true)
        let model = SharedEmailModel(service: service)
        await model.load()

        let paging = Task { await model.loadMore() }
        await service.waitForPageRequest()
        await model.selectMailbox("lettings")
        await service.finishPage(error: .http(status: 403))
        await paging.value

        XCTAssertEqual(model.capability, .available)
        XCTAssertEqual(model.selectedMailboxId, "lettings")
        XCTAssertEqual(model.messages.map(\.id), ["lettings-first"])
        XCTAssertNil(model.errorMessage)
    }

    func testMissingDelegatedGrantShowsCapabilityState() async {
        let service = SharedEmailFixture(failure: .server(status: 403, error: NativeAPIErrorEnvelope(
            code: "forbidden", message: "Grant shared email read access in Settings.", requestId: "request",
            retryable: false
        )))
        let model = SharedEmailModel(service: service)
        await model.load()
        XCTAssertEqual(model.capability, .authorisationRequired)
        XCTAssertEqual(model.errorMessage, "Grant shared email read access in Settings.")
        XCTAssertTrue(model.messages.isEmpty)
    }

    func testExpiredNativeSessionDoesNotClaimMicrosoftGrantIsMissing() async {
        let service = SharedEmailFixture(failure: .server(status: 401, error: NativeAPIErrorEnvelope(
            code: "unauthorised", message: "Session expired.", requestId: "request", retryable: false
        )))
        let model = SharedEmailModel(service: service)
        await model.load()
        XCTAssertEqual(model.capability, .unavailable("Sign in again to load shared email."))
        XCTAssertEqual(model.errorMessage, "Sign in again to load shared email.")
    }

    func testOpeningMessageExposesRowProgressAndRejectsRedundantOpen() async {
        let service = SharedEmailFixture(messageDelay: .milliseconds(100))
        let model = SharedEmailModel(service: service)
        await model.load()
        let message = model.messages[0]

        let opening = Task { await model.open(message) }
        while model.readingMessageId == nil { await Task.yield() }
        XCTAssertEqual(model.readingMessageId, message.id)

        await model.open(message)
        await opening.value

        XCTAssertNil(model.readingMessageId)
        XCTAssertEqual(model.selectedMessage?.id, message.id)
        let requests = await service.messageRequests
        XCTAssertEqual(requests, [message.id])
    }

    func testWebSettingsDestinationsUseSignInSafeAccountRoutes() throws {
        let origin = try XCTUnwrap(URL(string: "https://reagent.example"))
        XCTAssertEqual(
            SharedEmailWebDestination.settings(.connections, origin: origin)?.absoluteString,
            "https://reagent.example/account#connections"
        )
        XCTAssertEqual(
            SharedEmailWebDestination.settings(.agency, origin: origin)?.absoluteString,
            "https://reagent.example/account#settings/agency"
        )
    }
}

private struct EmailListRequest: Equatable {
    let mailboxId: String
    let cursor: String?
}

private actor SharedEmailFixture: SharedEmailServing {
    let configuredMailboxes: [SharedMailboxAddress]
    let failure: APIClientError?
    let messageDelay: Duration?
    private let delayPaging: Bool
    private var delayFirstDirectory: Bool
    private let directoryStarted = AsyncStream<Void>.makeStream()
    private var pendingDirectory: CheckedContinuation<Void, Never>?
    private let pageStarted = AsyncStream<Void>.makeStream()
    private var pendingPage: CheckedContinuation<Void, any Error>?
    var listRequests: [EmailListRequest] = []
    var messageRequests: [String] = []

    init(mailboxes: [SharedMailboxAddress] = [
        SharedMailboxAddress(id: "sales", label: "Sales", address: "sales@example.ie"),
        SharedMailboxAddress(id: "lettings", label: "Lettings", address: "lettings@example.ie"),
    ], failure: APIClientError? = nil, messageDelay: Duration? = nil, delayPaging: Bool = false,
        delayFirstDirectory: Bool = false
    ) {
        configuredMailboxes = mailboxes
        self.failure = failure
        self.messageDelay = messageDelay
        self.delayPaging = delayPaging
        self.delayFirstDirectory = delayFirstDirectory
    }

    func mailboxes() async throws -> [SharedMailboxAddress] {
        if delayFirstDirectory {
            delayFirstDirectory = false
            await withCheckedContinuation { continuation in
                pendingDirectory = continuation
                directoryStarted.continuation.yield(())
                directoryStarted.continuation.finish()
            }
        }
        return configuredMailboxes
    }

    func waitForDirectoryRequest() async {
        for await _ in directoryStarted.stream { return }
    }

    func finishDirectoryRequest() {
        pendingDirectory?.resume()
        pendingDirectory = nil
    }

    func inbox(mailboxId: String, cursor: String?) async throws -> SharedMailboxPage {
        listRequests.append(EmailListRequest(mailboxId: mailboxId, cursor: cursor))
        if let failure { throw failure }
        if delayPaging, cursor != nil {
            try await withCheckedThrowingContinuation { continuation in
                pendingPage = continuation
                pageStarted.continuation.yield(())
                pageStarted.continuation.finish()
            }
        }
        if mailboxId == "lettings" {
            return SharedMailboxPage(messages: [emailMessage(id: "lettings-first")], nextCursor: nil)
        }
        return SharedMailboxPage(
            messages: [emailMessage(id: cursor == nil ? "one" : "two")],
            nextCursor: cursor == nil ? "page-two" : nil
        )
    }

    func waitForPageRequest() async {
        for await _ in pageStarted.stream { return }
    }

    func finishPage(error: APIClientError? = nil) {
        if let error { pendingPage?.resume(throwing: error) }
        else { pendingPage?.resume() }
        pendingPage = nil
    }

    func message(mailboxId _: String, messageId: String) async throws -> SharedMailboxMessageDetail {
        messageRequests.append(messageId)
        if let messageDelay { try await Task.sleep(for: messageDelay) }
        let message = emailMessage(id: messageId)
        return SharedMailboxMessageDetail(
            id: message.id,
            subject: message.subject,
            from: message.from,
            to: message.to,
            date: message.date,
            snippet: message.snippet,
            unread: message.unread,
            text: "Plain body"
        )
    }
}

private func emailMessage(id: String) -> SharedMailboxMessage {
    SharedMailboxMessage(
        id: id,
        subject: "Viewing request",
        from: "Buyer <buyer@example.ie>",
        to: "sales@example.ie",
        date: "2026-11-24T10:00:00.000Z",
        snippet: "Could I arrange a viewing?",
        unread: true
    )
}

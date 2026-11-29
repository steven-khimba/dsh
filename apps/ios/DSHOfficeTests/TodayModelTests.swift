@testable import DSHOffice
import XCTest

private actor TodayStub: TodayServing {
    enum Failure: Error { case expected }
    private var failingSection: TodaySection?
    private var apiFailure: APIClientError?
    private var delaysWork = false
    private var workDelayStarted = false
    private var workDelayWaiter: CheckedContinuation<Void, Never>?

    init(failingSection: TodaySection? = nil) {
        self.failingSection = failingSection
    }

    func fail(_ section: TodaySection?, error: APIClientError? = nil) {
        failingSection = section
        apiFailure = error
    }

    func delayWork(_ enabled: Bool) {
        delaysWork = enabled
        workDelayStarted = false
    }

    func waitUntilWorkDelayStarted() async {
        if workDelayStarted { return }
        await withCheckedContinuation { workDelayWaiter = $0 }
    }

    func attention() async throws -> TodayAttentionResponse {
        if failingSection == .attention {
            if let apiFailure { throw apiFailure }
            throw Failure.expected
        }
        return TodayAttentionResponse(
            section: "attention",
            items: [.init(propertyId: "property-1", address: "1 Main Street", action: "Review", stage: .details)],
            updatedAt: "2026-11-24T12:00:00Z",
            attentionIncomplete: false,
            attentionScanned: 1
        )
    }

    func work() async throws -> TodayWorkResponse {
        if delaysWork {
            workDelayStarted = true
            workDelayWaiter?.resume()
            workDelayWaiter = nil
            try? await Task.sleep(for: .milliseconds(50))
        }
        if failingSection == .work {
            if let apiFailure { throw apiFailure }
            throw Failure.expected
        }
        return TodayWorkResponse(
            section: "work",
            items: [],
            updatedAt: "2026-11-24T12:00:00Z",
            drafts: [],
            propertyDraftsUnavailable: false
        )
    }

    func schedule() async throws -> TodayScheduleResponse {
        if failingSection == .schedule { throw Failure.expected }
        return TodayScheduleResponse(section: "schedule", items: [], updatedAt: "2026-11-24T12:00:00Z")
    }
}

final class TodayModelTests: XCTestCase {
    func testValuationActivitiesConvergeOnTerminalAccountFailureWithoutBreakingColdLaunchRestore() {
        let scope = ValuationActivityAttributes.Scope(
            userID: "user", organisationID: "agency", workspaceID: String(repeating: "a", count: 32)
        )

        XCTAssertEqual(
            AccountRootView.valuationActivityReconciliation(phase: .launching, scope: nil), .preserve
        )
        XCTAssertEqual(
            AccountRootView.valuationActivityReconciliation(
                phase: .launching, scope: nil, explicitOrganisationSwitch: true
            ),
            .keep(nil)
        )
        XCTAssertEqual(
            AccountRootView.valuationActivityReconciliation(phase: .ready, scope: scope), .keep(scope)
        )
        XCTAssertEqual(
            AccountRootView.valuationActivityReconciliation(phase: .unavailable, scope: nil), .keep(nil)
        )
    }

    func testDraftSummariesUseHonestTitlesAndOnlyVerifiedWebRoutes() {
        let schedule = TodayDraftSummary(
            id: "schedule:one", kind: "schedule", resourceId: "one", updatedAt: 1_700_000_000
        )
        let property = TodayDraftSummary(
            id: "property-details:one", kind: "property-details", resourceId: "one", updatedAt: 1_700_000_000
        )
        let chat = TodayDraftSummary(
            id: "chat:one", kind: "chat", resourceId: "one", updatedAt: 1_700_000_000
        )

        XCTAssertEqual(schedule.title, "Scheduled task draft")
        XCTAssertEqual(schedule.exactWebFragment, "scheduled")
        XCTAssertEqual(property.title, "Property draft")
        XCTAssertNil(property.exactWebFragment)
        XCTAssertEqual(chat.title, "Unsent chat message")
        XCTAssertNil(chat.exactWebFragment)
    }

    @MainActor
    func testSectionsLoadIndependentlyWhenOneFails() async {
        let model = TodayModel(repository: TodayStub(failingSection: .work))
        await model.loadAll()

        if case let .loaded(response) = model.attention {
            XCTAssertEqual(response.items.first?.propertyId, "property-1")
        } else {
            XCTFail("Attention should load")
        }
        if case .failed = model.work {} else {
            XCTFail("Work should fail independently")
        }
        if case .loaded = model.schedule {} else {
            XCTFail("Schedule should load")
        }
    }

    @MainActor
    func testRefreshFailureRetainsPreviouslyAuthorisedContent() async {
        let repository = TodayStub()
        let model = TodayModel(repository: repository)
        await model.loadWork()
        await repository.fail(.work)

        await model.loadWork()

        XCTAssertEqual(model.work.value?.section, "work")
        XCTAssertNotNil(model.work.refreshFailure)
        XCTAssertFalse(model.work.isRefreshing)
    }

    @MainActor
    func testAuthorityRefreshFailureClearsPreviouslyLoadedContent() async {
        let repository = TodayStub()
        let model = TodayModel(repository: repository)
        await model.loadWork()
        await repository.fail(.work, error: .organisationMismatch(expected: "org-a", received: "org-b"))

        await model.loadWork()

        XCTAssertNil(model.work.value)
        if case .failed = model.work {} else { XCTFail("Authority failure must clear cached content") }
    }

    @MainActor
    func testGatewayAuthorityStatusesClearPreviouslyLoadedContent() async {
        for status in [401, 403, 409] {
            let repository = TodayStub()
            let model = TodayModel(repository: repository)
            await model.loadWork()
            await repository.fail(.work, error: .http(status: status))

            await model.loadWork()

            XCTAssertNil(model.work.value, "Status \(status) must clear cached content")
            if case .failed = model.work {} else {
                XCTFail("Status \(status) must fail closed")
            }
        }
    }

    @MainActor
    func testCrmUpstreamFailureClearsPropertyAttentionPreview() async {
        let repository = TodayStub()
        let model = TodayModel(repository: repository)
        await model.loadAttention()
        await repository.fail(.attention, error: .http(status: 503))

        await model.loadAttention()

        XCTAssertNil(model.attention.value)
        if case .failed = model.attention {} else { XCTFail("CRM failure must clear the derived preview") }
    }

    @MainActor
    func testCancellationRestoresContentWhenRepositoryReturnsSuccessfully() async {
        let repository = TodayStub()
        let model = TodayModel(repository: repository)
        await model.loadWork()
        await repository.delayWork(true)

        let refresh = Task { await model.loadWork() }
        await repository.waitUntilWorkDelayStarted()
        refresh.cancel()
        await refresh.value

        XCTAssertEqual(model.work.value?.section, "work")
        XCTAssertFalse(model.work.isRefreshing)
        XCTAssertNil(model.work.refreshFailure)
    }

    @MainActor
    func testCancelledRetryPreservesStaleWarning() async {
        let repository = TodayStub()
        let model = TodayModel(repository: repository)
        await model.loadWork()
        await repository.fail(.work)
        await model.loadWork()
        let warning = model.work.refreshFailure
        await repository.fail(nil)
        await repository.delayWork(true)

        let refresh = Task { await model.loadWork() }
        await repository.waitUntilWorkDelayStarted()
        refresh.cancel()
        await refresh.value

        XCTAssertNotNil(warning)
        XCTAssertEqual(model.work.refreshFailure, warning)
        XCTAssertFalse(model.work.isRefreshing)
    }

    @MainActor
    func testCancellationDoesNotOverrideAuthorityFailure() async {
        let repository = TodayStub()
        let model = TodayModel(repository: repository)
        await model.loadWork()
        await repository.fail(.work, error: .http(status: 403))
        await repository.delayWork(true)

        let refresh = Task { await model.loadWork() }
        await repository.waitUntilWorkDelayStarted()
        refresh.cancel()
        await refresh.value

        XCTAssertNil(model.work.value)
        if case .failed = model.work {} else { XCTFail("Authority failure must clear previous content") }
    }
}

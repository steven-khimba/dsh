@testable import DSHOffice
import XCTest

private actor TodayStub: TodayServing {
    enum Failure: Error { case expected }
    let failingSection: TodaySection?

    init(failingSection: TodaySection? = nil) {
        self.failingSection = failingSection
    }

    func attention() async throws -> TodayAttentionResponse {
        if failingSection == .attention { throw Failure.expected }
        return TodayAttentionResponse(
            section: "attention",
            items: [.init(propertyId: "property-1", address: "1 Main Street", action: "Review", stage: .details)],
            updatedAt: "2026-11-24T12:00:00Z",
            attentionIncomplete: false,
            attentionScanned: 1
        )
    }

    func work() async throws -> TodayWorkResponse {
        if failingSection == .work { throw Failure.expected }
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
}

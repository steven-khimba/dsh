@testable import DSHOffice
import Foundation
import XCTest

final class ValuationLiveActivitiesPlanningTests: XCTestCase {
    private typealias Snapshot = ValuationLiveActivities.ActivitySnapshot
    private typealias Scope = ValuationActivityAttributes.Scope

    private let scopeA = Scope(userID: "alice", organisationID: "org-a", workspaceID: "ws-a")
    private let scopeB = Scope(userID: "alice", organisationID: "org-b", workspaceID: "ws-b")

    private func snapshot(
        _ id: UUID, scope: Scope, stale: TimeInterval? = nil, isLive: Bool = true, conversation: String = "conv"
    ) -> Snapshot {
        Snapshot(
            id: id, conversationID: conversation, scope: scope,
            staleDate: stale.map { Date(timeIntervalSince1970: $0) }, isLive: isLive
        )
    }

    func testRecoveryPlanFiltersScopeLivenessAndDismissingAndSortsFreshestFirst() {
        let fresh = UUID(), stale = UUID(), ended = UUID(), otherScope = UUID(), dismissing = UUID()
        let snapshots = [
            snapshot(stale, scope: scopeA, stale: 100),
            snapshot(fresh, scope: scopeA, stale: 200),
            snapshot(ended, scope: scopeA, stale: 300, isLive: false),
            snapshot(otherScope, scope: scopeB, stale: 400),
            snapshot(dismissing, scope: scopeA, stale: 500),
        ]
        let plan = ValuationLiveActivities.recoveryPlan(
            from: snapshots, scope: scopeA, dismissing: [dismissing])
        XCTAssertEqual(plan.map(\.id), [fresh, stale])
    }

    func testRecoveryPlanTreatsMissingStaleDateAsLeastFresh() {
        let dated = UUID(), undated = UUID()
        let snapshots = [
            snapshot(undated, scope: scopeA),
            snapshot(dated, scope: scopeA, stale: 100),
        ]
        XCTAssertEqual(
            ValuationLiveActivities.recoveryPlan(from: snapshots, scope: scopeA, dismissing: []).map(\.id),
            [dated, undated]
        )
    }

    func testOutOfScopeSnapshotsSelectsOnlyOtherScopes() {
        let mine = UUID(), theirs = UUID()
        let snapshots = [snapshot(mine, scope: scopeA), snapshot(theirs, scope: scopeB)]
        XCTAssertEqual(
            ValuationLiveActivities.outOfScopeSnapshots(from: snapshots, keeping: scopeA).map(\.id),
            [theirs]
        )
        XCTAssertEqual(
            ValuationLiveActivities.outOfScopeSnapshots(from: snapshots, keeping: nil).map(\.id),
            [mine, theirs]
        )
    }

    func testInitialStatusMapping() {
        XCTAssertEqual(ValuationLiveActivities.initialStatus(for: .queued), .working)
        XCTAssertEqual(ValuationLiveActivities.initialStatus(for: .running), .working)
        XCTAssertEqual(ValuationLiveActivities.initialStatus(for: .needsInput), .needsInput)
        XCTAssertNil(ValuationLiveActivities.initialStatus(for: .completed))
        XCTAssertNil(ValuationLiveActivities.initialStatus(for: .failed))
    }
}

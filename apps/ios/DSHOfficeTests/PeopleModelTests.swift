@testable import DSHOffice
import XCTest

private actor PeopleStub: PeopleServing {
    private var slowSearchStarted = false
    private var slowSearchStartWaiter: CheckedContinuation<Void, Never>?
    private var slowSearchGate: CheckedContinuation<Void, Never>?

    func list(kind: PartyKind, query: String, after _: String?) async throws -> PeopleDirectoryResult {
        if query == "Slow search" {
            slowSearchStarted = true
            slowSearchStartWaiter?.resume(returning: ())
            slowSearchStartWaiter = nil
            await withCheckedContinuation { slowSearchGate = $0 }
        }
        let title = query.isEmpty ? "Record" : query
        let data = PeopleRecordData(
            displayName: kind == .person ? title : nil, givenName: nil, familyName: nil,
            assignedStaffId: nil, preferredChannel: nil, emails: [], telephones: [], addresses: [],
            source: nil, legalName: kind == .organisation ? title : nil, tradingName: nil, entityType: nil,
            registrationJurisdiction: nil, registrationNumber: nil,
            name: kind == .partyGroup ? title : nil, purpose: nil
        )
        return PeopleDirectoryResult(
            records: [.init(
                id: "\(kind.rawValue)-1",
                kind: kind,
                revision: 1,
                archivedAt: nil,
                data: data,
                legacyName: nil
            )],
            nextCursor: nil
        )
    }

    func waitUntilSlowSearchStarted() async {
        if slowSearchStarted { return }
        await withCheckedContinuation { slowSearchStartWaiter = $0 }
    }

    func releaseSlowSearch() {
        slowSearchGate?.resume(returning: ())
        slowSearchGate = nil
    }

    func detail(id _: String) async throws -> PartyDetailResult {
        throw PeopleRepositoryError.wrongRecord
    }

    func staff() async throws -> [StaffMember] {
        [.init(id: "staff-1", name: "Staff Member", email: nil, phone: nil, roles: [])]
    }
}

final class PeopleModelTests: XCTestCase {
    func testContactLinksUseOneRecipientAndTheSystemApps() {
        let mobile = "  +44 (7700) 900-142  "
        XCTAssertEqual(PeopleContactAction.call.url(for: mobile)?.absoluteString, "tel:+447700900142")
        XCTAssertEqual(PeopleContactAction.message.url(for: mobile)?.absoluteString, "sms:+447700900142")
        XCTAssertEqual(PeopleContactAction.call.url(for: "087 123 4567")?.absoluteString, "tel:0871234567")
        let email = PeopleContactAction.email.url(for: " ada+sales@example.test ")
        XCTAssertEqual(email?.absoluteString, "mailto:ada+sales@example.test")
        XCTAssertNil(email?.query)
    }

    func testContactLinksRejectMissingNumbersAndAdditionalRecipients() {
        for value in ["", "+", "+44 (0)7700 900 142", "087 123 4567, 088 234 5678", "087 123 4567\n456"] {
            XCTAssertNil(PeopleContactAction.call.url(for: value))
            XCTAssertNil(PeopleContactAction.message.url(for: value))
        }
        XCTAssertNil(PeopleContactAction.email.url(for: "ada@example.test;grace@example.test"))
        XCTAssertNil(PeopleContactAction.email.url(for: "ada@example.test\nBcc: grace@example.test"))
    }

    @MainActor
    func testDirectoryStateAndSearchStayWithEachPeopleSection() async {
        let model = PeopleModel(repository: PeopleStub())
        model.query = "Ada"
        await model.loadCurrent()

        model.selectedSection = .organisations
        model.query = "Khimba"
        await model.loadCurrent()
        model.selectedSection = .people

        XCTAssertEqual(model.query, "Ada")
        XCTAssertEqual(model.current.records.first?.name, "Ada")
        model.selectedSection = .organisations
        XCTAssertEqual(model.query, "Khimba")
        XCTAssertEqual(model.current.records.first?.kind, .organisation)
    }

    @MainActor
    func testStaffUsesRecordedValues() async {
        let model = PeopleModel(repository: PeopleStub())
        model.selectedSection = .staff
        await model.loadCurrent()

        XCTAssertEqual(model.staff.map(\.name), ["Staff Member"])
    }

    @MainActor
    func testClearingSearchRestoresDirectoryAndRejectsLateSearchResponse() async {
        let stub = PeopleStub()
        let model = PeopleModel(repository: stub)
        model.query = "Slow search"
        let slowSearch = Task { await model.loadCurrent() }
        await stub.waitUntilSlowSearchStarted()

        model.query = ""
        await model.loadCurrent()
        await stub.releaseSlowSearch()
        await slowSearch.value

        XCTAssertEqual(model.current.records.map(\.name), ["Record"])
        XCTAssertNil(model.current.nextCursor)
    }
}

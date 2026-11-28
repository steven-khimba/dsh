@testable import DSHOffice
import Foundation
import Testing

struct TodoSourceContextTests {
    @Test func opensAnExactCalendarEventAfterBothAuthorityChecks() async throws {
        let calendar = LinkedCalendarFixture()
        let source = TodoSource(type: "calendar", id: "linked-event", parentId: "calendar")
        let authority = LinkedSourceAuthority(source: source, permittedChecks: 2)
        let context = TodoSourceContext(calendar: calendar)
        let opened = try await context.open(task: task(with: source), index: 0, through: authority)
        guard case let .calendar(event) = opened else {
            Issue.record("Expected a calendar event")
            return
        }
        #expect(event.id == source.id)
        #expect(await calendar.requestedIDs == [source.id])
        #expect(await authority.checkCount == 2)
    }

    @Test func doesNotContactDestinationOwnerWhenTheLinkIsDenied() async {
        let calendar = LinkedCalendarFixture()
        let source = TodoSource(type: "calendar", id: "linked-event", parentId: nil)
        let authority = LinkedSourceAuthority(source: source, permittedChecks: 0)
        let context = TodoSourceContext(calendar: calendar)
        await #expect(throws: LinkedSourceFixtureError.denied) {
            try await context.open(task: task(with: source), index: 0, through: authority)
        }
        #expect(await calendar.requestedIDs.isEmpty)
    }

    @Test func releasesPrivateFileWhenTheLinkIsLostDuringLoading() async {
        let files = LinkedFileFixture()
        let source = TodoSource(type: "file", id: UUID().uuidString, parentId: nil)
        let authority = LinkedSourceAuthority(source: source, permittedChecks: 1)
        let context = TodoSourceContext(files: files)
        await #expect(throws: LinkedSourceFixtureError.denied) {
            try await context.open(task: task(with: source), index: 0, through: authority)
        }
        #expect(await files.opened == 1)
        #expect(await files.closed == 1)
    }

    @Test func rejectsASubstitutedReferenceBeforeOpeningIt() async {
        let calendar = LinkedCalendarFixture()
        let original = TodoSource(type: "calendar", id: "original", parentId: nil)
        let changed = TodoSource(type: "calendar", id: "changed", parentId: nil)
        let authority = LinkedSourceAuthority(source: changed, permittedChecks: 2)
        let context = TodoSourceContext(calendar: calendar)
        await #expect(throws: TodoSourceError.invalidReference) {
            try await context.open(task: task(with: original), index: 0, through: authority)
        }
        #expect(await calendar.requestedIDs.isEmpty)
    }

    private func task(with source: TodoSource) -> TodoTask {
        TodoTask(
            id: "task", title: "Follow up", notes: "", dueDate: nil, priority: .normal,
            status: .todo, checklist: [], sources: [source], conversations: [], archived: false,
            revision: 1, createdAt: "", updatedAt: ""
        )
    }
}

private enum LinkedSourceFixtureError: Error {
    case denied
}

private actor LinkedSourceAuthority: TodoSourceServing {
    private let source: TodoSource
    private let permittedChecks: Int
    private(set) var checkCount = 0

    init(source: TodoSource, permittedChecks: Int) {
        self.source = source
        self.permittedChecks = permittedChecks
    }

    func source(task _: TodoTask, index _: Int) async throws -> TodoSource {
        checkCount += 1
        guard checkCount <= permittedChecks else { throw LinkedSourceFixtureError.denied }
        return source
    }
}

private actor LinkedCalendarFixture: CalendarServing {
    private(set) var requestedIDs: [String] = []

    func event(id: String) async throws -> OfficeCalendarEvent {
        requestedIDs.append(id)
        return OfficeCalendarEvent(
            id: id, calendarId: "calendar", title: "Viewing", start: "2026-11-24T10:00:00Z",
            end: "2026-11-24T11:00:00Z", allDay: false, location: nil, notes: nil,
            revision: 1, createdAt: "", updatedAt: "", mock: true
        )
    }

    func initial(start _: Date, end _: Date) async throws -> CalendarInitialResponse {
        throw LinkedSourceFixtureError.denied
    }

    func events(start _: Date, end _: Date, sourceIds _: Set<String>) async throws -> [OfficeCalendarEvent] {
        throw LinkedSourceFixtureError.denied
    }

    func create(fields _: CalendarEventFields) async throws -> OfficeCalendarEvent {
        throw LinkedSourceFixtureError.denied
    }

    func update(
        id _: String, expectedRevision _: Int, fields _: CalendarEventFields
    ) async throws -> OfficeCalendarEvent {
        throw LinkedSourceFixtureError.denied
    }

    func delete(id _: String, expectedRevision _: Int) async throws {
        throw LinkedSourceFixtureError.denied
    }
}

private actor LinkedFileFixture: WorkspaceFileServing {
    private(set) var opened = 0
    private(set) var closed = 0

    func files(cursor _: String?) async throws -> WorkspaceFilePage { throw LinkedSourceFixtureError.denied }

    func file(id: UUID) async throws -> WorkspaceFile {
        WorkspaceFile(
            id: id, filename: "brochure.pdf", contentType: "application/pdf", bytes: 4,
            digest: String(repeating: "a", count: 64), kind: .generated, version: 1, createdAt: 0
        )
    }

    func presentation(for file: WorkspaceFile) async throws -> DocumentPresentation {
        opened += 1
        return DocumentPresentation(id: file.id, filename: file.filename, kind: .pdf, files: [])
    }

    func exportFile(_: WorkspaceFile) async throws -> DocumentExport { throw LinkedSourceFixtureError.denied }

    func close(_: DocumentPresentation) async { closed += 1 }
    func closeExport(_: DocumentExport) async {}
    func purgeDocuments() async {}
}

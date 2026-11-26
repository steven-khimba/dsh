@testable import DSHOffice
import Foundation
import Testing

@MainActor
struct LinkedWorkspaceFileTests {
    @Test func resolvesAndPreviewsTheRequestedFileVersion() async throws {
        let id = UUID()
        let repository = LinkedFileFixture(returnedID: id)
        let model = FilesModel(repository: repository)
        let opening = try #require(model.open(id: id))
        await opening.value

        let lookedUp = await repository.lookups
        let previewed = await repository.previewedFiles
        #expect(lookedUp == [id])
        #expect(previewed.map(\.version) == [3])
        #expect(model.presentation?.filename == "Valuation.pdf")
        #expect(model.openingFileID == nil)
        await model.closePresentation()
        #expect(await repository.closedCount == 1)
        #expect(model.presentation == nil)
    }

    @Test func doesNotPreviewAReplacementFileAtTheSameLink() async throws {
        let repository = LinkedFileFixture(returnedID: UUID())
        let model = FilesModel(repository: repository)
        let opening = try #require(model.open(id: UUID()))
        await opening.value

        #expect(await repository.previewedFiles.isEmpty)
        #expect(model.presentation == nil)
        #expect(model.failure != nil)
    }

    @Test func closingDuringLookupNeverStartsPreview() async throws {
        let id = UUID()
        let repository = LinkedFileFixture(returnedID: id, pausesLookup: true)
        let model = FilesModel(repository: repository)
        let opening = try #require(model.open(id: id))
        await repository.waitForLookup()
        model.discardPreview()
        await repository.finishLookup()
        await opening.value

        #expect(await repository.previewedFiles.isEmpty)
        #expect(model.openingFileID == nil)
        #expect(model.presentation == nil)
    }
}

private actor LinkedFileFixture: WorkspaceFileServing {
    let returnedID: UUID
    let pausesLookup: Bool
    private(set) var lookups: [UUID] = []
    private(set) var previewedFiles: [WorkspaceFile] = []
    private(set) var closedCount = 0
    private var lookup: CheckedContinuation<Void, Never>?
    private var waitingForLookup: CheckedContinuation<Void, Never>?

    init(returnedID: UUID, pausesLookup: Bool = false) {
        self.returnedID = returnedID
        self.pausesLookup = pausesLookup
    }

    func files(cursor _: String?) async throws -> WorkspaceFilePage {
        WorkspaceFilePage(revision: "1", items: [], nextCursor: nil)
    }

    func file(id: UUID) async throws -> WorkspaceFile {
        lookups.append(id)
        if pausesLookup {
            await withCheckedContinuation {
                lookup = $0
                waitingForLookup?.resume()
                waitingForLookup = nil
            }
        }
        return WorkspaceFile(
            id: returnedID, filename: "Valuation.pdf", contentType: "application/pdf",
            bytes: 4, digest: String(repeating: "a", count: 64), kind: .generated, version: 3, createdAt: 0
        )
    }

    func waitForLookup() async {
        if lookup == nil { await withCheckedContinuation { waitingForLookup = $0 } }
    }

    func finishLookup() {
        lookup?.resume()
        lookup = nil
    }

    func presentation(for file: WorkspaceFile) async throws -> DocumentPresentation {
        previewedFiles.append(file)
        return DocumentPresentation(id: UUID(), filename: file.filename, kind: .pdf, files: [])
    }

    func close(_: DocumentPresentation) async { closedCount += 1 }
    func purgeDocuments() async {}
}

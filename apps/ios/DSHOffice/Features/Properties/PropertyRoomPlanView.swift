import RoomPlan
import SwiftUI
import UIKit

struct PrivateRoomPlanEvidence: Decodable, Equatable, Sendable {
    let id: String
    let filename: String
    let contentType: String
    let bytes: Int
    let digest: String
    let kind: String
    let version: Int
}

protocol RoomPlanEvidenceUploading: Sendable {
    func uploadRoomPlanEvidence(_ data: Data, filename: String, digest: String) async throws -> PrivateRoomPlanEvidence
}

private struct PropertyRoomCapture: Sendable {
    let room: CapturedRoom
    let summary: PropertyRoomScanSummary
}

struct PropertyRoomScanSummary: Equatable, Sendable {
    let floorWidthMetres: Double?
    let floorLengthMetres: Double?
    let wallCount: Int
    let doorCount: Int
    let windowCount: Int
    let openingCount: Int
    let objectCount: Int

    init(room: CapturedRoom) {
        let bounds = room.floors.compactMap { Self.boundingDimensions($0.dimensions) }
            .max { $0.width * $0.length < $1.width * $1.length }
        floorWidthMetres = bounds?.width
        floorLengthMetres = bounds?.length
        wallCount = room.walls.count
        doorCount = room.doors.count
        windowCount = room.windows.count
        openingCount = room.openings.count
        objectCount = room.objects.count
    }

    init(
        floorWidthMetres: Double?, floorLengthMetres: Double?, wallCount: Int,
        doorCount: Int, windowCount: Int, openingCount: Int, objectCount: Int
    ) {
        if let floorWidthMetres, let floorLengthMetres,
           floorWidthMetres.isFinite, floorLengthMetres.isFinite,
           floorWidthMetres > 0, floorLengthMetres > 0 {
            self.floorWidthMetres = min(floorWidthMetres, floorLengthMetres)
            self.floorLengthMetres = max(floorWidthMetres, floorLengthMetres)
        } else {
            self.floorWidthMetres = nil
            self.floorLengthMetres = nil
        }
        self.wallCount = wallCount
        self.doorCount = doorCount
        self.windowCount = windowCount
        self.openingCount = openingCount
        self.objectCount = objectCount
    }

    var dimensions: String? {
        guard let floorWidthMetres, let floorLengthMetres else { return nil }
        return "\(measurement(floorWidthMetres)) × \(measurement(floorLengthMetres))"
    }

    func draftEvidence(
        property: PropertyRecord,
        roomName: String,
        evidence: PrivateRoomPlanEvidence? = nil
    ) -> String {
        let name = roomName.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = name.isEmpty ? "Scanned room" : name
        let size = dimensions.map { "\nIndicative bounding dimensions: \($0)" } ?? ""
        let privateFile = evidence.map {
            """

            Private RoomPlan source: \($0.filename)
            Workspace file ID: \($0.id)
            Workspace file version: \($0.version)
            SHA-256: \($0.digest)
            File bytes: \($0.bytes)
            """
        } ?? ""
        let caution = "Treat these automated measurements as indicative. Ask me to verify dimensions and "
            + "professional assumptions before using them in a valuation report."
        return """
        Prepare a draft valuation note using this reviewed RoomPlan capture as indicative evidence.

        Property: \(property.title)
        CRM property ID: \(property.id)
        CRM source revision: \(property.revision)
        Room: \(label)\(size)
        Detected structure: \(wallCount) walls, \(doorCount) doors, \(windowCount) windows, \(openingCount) openings
        Detected objects: \(objectCount)\(privateFile)

        \(caution)
        """
    }

    static func boundingDimensions(_ dimensions: SIMD3<Float>) -> (width: Double, length: Double)? {
        let extents = [dimensions.x, dimensions.y, dimensions.z]
            .filter { $0.isFinite && $0 > 0 }
            .map(Double.init)
            .sorted(by: >)
        guard extents.count >= 2 else { return nil }
        return (width: extents[1], length: extents[0])
    }

    private func measurement(_ value: Double) -> String {
        Measurement(value: value, unit: UnitLength.meters)
            .formatted(.measurement(
                width: .abbreviated,
                usage: .asProvided,
                numberFormatStyle: .number.precision(.fractionLength(2))
            ))
    }
}

struct PropertyRoomPlanPilotView: View {
    let property: PropertyRecord
    let workModel: WorkModel
    let uploader: any RoomPlanEvidenceUploading
    @Environment(\.dismiss) private var dismiss
    @State private var stopRequested = false
    @State private var capture: PropertyRoomCapture?
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            Group {
                if let capture {
                    PropertyRoomScanReview(
                        property: property,
                        capture: capture,
                        workModel: workModel,
                        uploader: uploader
                    )
                } else if let failure {
                    ContentUnavailableView {
                        Label("Room scan unavailable", systemImage: "viewfinder")
                    } description: {
                        Text(failure)
                    } actions: {
                        Button("Close") { dismiss() }
                    }
                } else {
                    PropertyRoomCaptureView(
                        stopRequested: stopRequested,
                        onComplete: {
                            capture = PropertyRoomCapture(room: $0, summary: PropertyRoomScanSummary(room: $0))
                        },
                        onFailure: { _ in failure = "The room could not be processed. Try the scan again." }
                    )
                    .ignoresSafeArea(edges: .bottom)
                }
            }
            .navigationTitle(capture == nil ? "Scan room" : "Review room scan")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                if capture == nil, failure == nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { stopRequested = true }
                            .accessibilityHint("Finishes scanning and prepares indicative dimensions")
                    }
                }
            }
        }
        .interactiveDismissDisabled(capture == nil && failure == nil)
    }
}

private struct PropertyRoomCaptureView: UIViewControllerRepresentable {
    let stopRequested: Bool
    let onComplete: @MainActor (CapturedRoom) -> Void
    let onFailure: @MainActor (Error?) -> Void

    func makeUIViewController(context _: Context) -> PropertyRoomCaptureController {
        PropertyRoomCaptureController(onComplete: onComplete, onFailure: onFailure)
    }

    func updateUIViewController(_ controller: PropertyRoomCaptureController, context _: Context) {
        if stopRequested { controller.finishCapture() }
    }

    static func dismantleUIViewController(_ controller: PropertyRoomCaptureController, coordinator _: Void) {
        controller.cancelCapture()
    }
}

@MainActor
private final class PropertyRoomCaptureController: UIViewController, @preconcurrency RoomCaptureViewDelegate {
    private let captureView = RoomCaptureView(frame: .zero)
    private let onComplete: @MainActor (CapturedRoom) -> Void
    private let onFailure: @MainActor (Error?) -> Void
    private var hasFinished = false
    private var isCancelled = false

    init(
        onComplete: @escaping @MainActor (CapturedRoom) -> Void,
        onFailure: @escaping @MainActor (Error?) -> Void
    ) {
        self.onComplete = onComplete
        self.onFailure = onFailure
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) { nil }

    override func loadView() {
        captureView.delegate = self
        view = captureView
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !hasFinished else { return }
        captureView.captureSession.run(configuration: RoomCaptureSession.Configuration())
    }

    func finishCapture() {
        guard !hasFinished else { return }
        hasFinished = true
        captureView.captureSession.stop()
    }

    func cancelCapture() {
        guard !hasFinished else { return }
        isCancelled = true
        hasFinished = true
        captureView.captureSession.stop()
    }

    func captureView(shouldPresent _: CapturedRoomData, error: Error?) -> Bool {
        guard !isCancelled else { return false }
        if error != nil { onFailure(error) }
        return error == nil
    }

    func captureView(didPresent processedResult: CapturedRoom, error: Error?) {
        guard !isCancelled else { return }
        guard error == nil else {
            onFailure(error)
            return
        }
        onComplete(processedResult)
    }
}

private struct PropertyRoomScanReview: View {
    let property: PropertyRecord
    let capture: PropertyRoomCapture
    let workModel: WorkModel
    let uploader: any RoomPlanEvidenceUploading
    @State private var roomName = "Room"
    @State private var conversation: ConversationSummary?
    @State private var draftConversation: ConversationSummary?
    @State private var uploadedEvidence: PrivateRoomPlanEvidence?
    @State private var pendingExport: RoomPlanExportPayload?
    @State private var isSaving = false
    @State private var saveIssue: String?

    private var summary: PropertyRoomScanSummary { capture.summary }

    var body: some View {
        Form {
            Section("Captured evidence") {
                TextField("Room name", text: $roomName)
                if let dimensions = summary.dimensions {
                    OfficeFactRow(label: "Indicative bounding dimensions", value: dimensions)
                }
                OfficeFactRow(label: "Walls", value: String(summary.wallCount))
                OfficeFactRow(label: "Openings", value: String(summary.openingCount))
                OfficeFactRow(label: "Doors", value: String(summary.doorCount))
                OfficeFactRow(label: "Windows", value: String(summary.windowCount))
            }
            Section {
                Text("RoomPlan measurements are indicative and need professional verification.")
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
            Section {
                Button(isSaving ? "Saving scan and draft…" : "Save scan and valuation draft") {
                    isSaving = true
                }
                .disabled(isSaving || (draftConversation == nil && !workModel.canCreatePropertyConversation))
                if let saveIssue {
                    Text(saveIssue).foregroundStyle(OfficeTheme.secondaryText)
                }
            } footer: {
                Text(
                    "The USDZ is saved to private Files and the draft carries its exact identity with the CRM "
                        + "property ID and revision. If draft saving fails, the scan remains in Files for recovery. "
                        + "Open it in Files and choose Save copy to recover it. Review the draft before sending."
                )
            }
        }
        .task { await workModel.load() }
        .task(id: isSaving) {
            guard isSaving else { return }
            defer { isSaving = false }
            await saveDraft()
        }
        .navigationDestination(item: $conversation) { conversation in
            ConversationHistoryView(
                model: ConversationHistoryModel(conversation: conversation, repository: workModel.repository),
                composeModel: workModel.composeModel(for: conversation.id, sourceRevision: conversation.revision),
                resultRepository: workModel.resultRepository
            )
        }
    }

    private func saveDraft() async {
        saveIssue = nil
        if draftConversation == nil {
            draftConversation = await workModel.createPropertyConversation(
                propertyId: property.id, revision: property.revision
            )
        }
        guard let opened = draftConversation, !Task.isCancelled else {
            saveIssue = workModel.creationIssue?.message
                ?? "The property-bound Chat draft could not be opened. Try again."
            return
        }
        guard await verifyReviewedProperty() else { return }
        let evidence: PrivateRoomPlanEvidence
        do {
            if let uploadedEvidence {
                evidence = uploadedEvidence
            } else {
                evidence = try await uploadCapture()
            }
            uploadedEvidence = evidence
        } catch {
            saveIssue = "The private RoomPlan file could not be saved. Try again."
            return
        }
        guard await verifyReviewedProperty() else { return }
        guard !Task.isCancelled,
              let composer = workModel.composeModel(for: opened.id, sourceRevision: opened.revision) else {
            saveIssue = "The Chat draft could not be opened. Try again."
            return
        }
        composer.draft = summary.draftEvidence(property: property, roomName: roomName, evidence: evidence)
        guard await composer.persistDraftNow(), !Task.isCancelled else {
            saveIssue = composer.draftStatusMessage ?? "The protected draft could not be saved. Try again."
            return
        }
        conversation = opened
    }

    private func verifyReviewedProperty() async -> Bool {
        do {
            try await workModel.verifyPropertyContext(propertyId: property.id, revision: property.revision)
            return !Task.isCancelled
        } catch let APIClientError.server(status, envelope) where [403, 404, 409].contains(status) {
            saveIssue = envelope.message
        } catch {
            saveIssue = "The CRM property revision could not be verified. Try again."
        }
        return false
    }

    private func uploadCapture() async throws -> PrivateRoomPlanEvidence {
        let payload: RoomPlanExportPayload
        if let pendingExport {
            payload = pendingExport
        } else {
            let room = capture.room
            let propertyLabel = property.title
            payload = try await Task.detached(priority: .userInitiated) {
                try RoomPlanExportPayload(room: room, propertyLabel: propertyLabel)
            }.value
            try Task.checkCancellation()
            pendingExport = payload
        }
        try Task.checkCancellation()
        let receipt = try await uploader.uploadRoomPlanEvidence(
            payload.data,
            filename: payload.filename,
            digest: payload.digest
        )
        pendingExport = nil
        return receipt
    }
}

struct RoomPlanExportPayload: Sendable {
    static let maximumBytes = 20 * 1024 * 1024
    let data: Data
    let filename: String
    let digest: String

    init(room: CapturedRoom, propertyLabel: String, fileManager: FileManager = .default) throws {
        try self.init(
            propertyLabel: propertyLabel, roomIdentifier: room.identifier, fileManager: fileManager,
            exportTo: { url in try room.export(to: url, exportOptions: .parametric) }
        )
    }

    init(
        propertyLabel: String, roomIdentifier: UUID, fileManager: FileManager = .default,
        exportTo: (URL) throws -> Void
    ) throws {
        let directory = fileManager.temporaryDirectory
            .appendingPathComponent("roomplan-\(UUID().uuidString)", isDirectory: true)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? fileManager.removeItem(at: directory) }
        try fileManager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: directory.path)
        let filename = "RoomPlan-\(Self.safeLabel(propertyLabel))-\(roomIdentifier.uuidString.lowercased()).usdz"
        let url = directory.appendingPathComponent(filename, isDirectory: false)
        try exportTo(url)
        try fileManager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
        let exportedBytes = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize
        guard let exportedBytes, exportedBytes > 0, exportedBytes <= Self.maximumBytes else {
            throw RoomPlanExportError.invalidSize
        }
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        guard data.count == exportedBytes else { throw RoomPlanExportError.invalidSize }
        self.data = data
        self.filename = filename
        digest = ProtectedDocumentStore.digest(data)
    }

    static func safeLabel(_ value: String) -> String {
        var result = ""
        var separator = false
        let folded = value.folding(options: [.diacriticInsensitive, .widthInsensitive], locale: .current)
        for scalar in folded.unicodeScalars {
            let isASCIIAlphaNumeric = (48...57).contains(scalar.value)
                || (65...90).contains(scalar.value) || (97...122).contains(scalar.value)
            if isASCIIAlphaNumeric {
                result.unicodeScalars.append(scalar)
                separator = false
            } else if !result.isEmpty, !separator {
                result.append("-")
                separator = true
            }
            if result.utf8.count >= 48 { break }
        }
        let label = result.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return label.isEmpty ? "Property" : label
    }
}

private enum RoomPlanExportError: Error { case invalidSize }

import Foundation
import SwiftUI

enum InspectionFinding: String, Codable, CaseIterable, Identifiable, Sendable {
    case satisfactory
    case followUp = "follow_up"
    case notChecked = "not_checked"

    var id: String { rawValue }
    var title: String {
        switch self {
        case .satisfactory: "Satisfactory"
        case .followUp: "Follow-up needed"
        case .notChecked: "Unchecked"
        }
    }
}

struct InspectionChecklist: Codable, Sendable {
    let condition: InspectionFinding
    let safetyConcerns: InspectionFinding
    let repairs: InspectionFinding
}

struct AssignedTenancyInspection: Decodable, Identifiable, Sendable {
    enum Status: String, Decodable, Sendable {
        case scheduled, completed
    }

    let id: String
    let revision: Int
    let title: String
    let propertyCaption: String
    let scheduledDate: String
    let status: Status
    let checklist: InspectionChecklist?
    let occurredOn: String?
}

struct InspectionCursor: Codable, Sendable {
    let scheduledDate: String
    let id: String
}

struct AssignedInspectionsPage: Decodable, Sendable {
    let visits: [AssignedTenancyInspection]
    let next: InspectionCursor?
}

struct InspectionOutcome: Encodable, Sendable {
    let id: String
    let expectedRevision: Int
    let occurredOn: String
    let note: String
    let checklist: InspectionChecklist
}

private struct InspectionPageInput: Encodable, Sendable {
    let after: InspectionCursor?
    let limit: Int
}

private struct InspectionSubmission: Encodable, Sendable {
    let input: InspectionOutcome
    let idempotencyKey: String
}

protocol TenancyInspectionServing: Sendable {
    func inspections(after: InspectionCursor?) async throws -> AssignedInspectionsPage
    func submitInspection(_ input: InspectionOutcome) async throws -> AssignedTenancyInspection
}

extension LivePropertyRepository: TenancyInspectionServing {
    func inspections(after: InspectionCursor?) async throws -> AssignedInspectionsPage {
        let token = try await tokens.validAccessToken()
        let envelope: CRMOperationEnvelope<AssignedInspectionsPage> = try await api.post(
            path: "/api/mobile/v1/crm/operations/managed_tenancy.inspections.mine",
            body: CRMOperationRequest(input: InspectionPageInput(after: after, limit: 24)),
            authentication: .bearer(token),
            organisationId: organisationId
        )
        return envelope.result
    }

    func submitInspection(_ input: InspectionOutcome) async throws -> AssignedTenancyInspection {
        let token = try await tokens.validAccessToken()
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let fingerprint = ProtectedDocumentStore.digest(try encoder.encode(input))
        let envelope: CRMOperationEnvelope<AssignedTenancyInspection> = try await api.post(
            path: "/api/mobile/v1/crm/operations/managed_tenancy.inspections.submit",
            body: InspectionSubmission(input: input, idempotencyKey: "inspection-outcome-" + fingerprint),
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard envelope.result.id == input.id, envelope.result.status == .completed else {
            throw PropertyRepositoryError.wrongRecord
        }
        return envelope.result
    }
}

struct TenancyInspectionsView: View {
    let repository: any TenancyInspectionServing
    @State private var visits: [AssignedTenancyInspection] = []
    @State private var next: InspectionCursor?
    @State private var loading = false
    @State private var failure: String?

    var body: some View {
        List {
            if loading && visits.isEmpty {
                ProgressView("Loading inspections…")
            } else if let failure {
                Text(failure).foregroundStyle(.secondary)
                Button("Try again") { Task { await load(reset: true) } }
            } else if visits.isEmpty {
                Text("You have no assigned inspections.").foregroundStyle(.secondary)
            }
            ForEach(visits) { visit in
                NavigationLink {
                    TenancyInspectionDetail(visit: visit, repository: repository) { updated in
                        if let index = visits.firstIndex(where: { $0.id == updated.id }) {
                            visits[index] = updated
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(visit.title).font(.headline)
                        Text(visit.propertyCaption).foregroundStyle(.secondary)
                        Text(visit.status == .completed ? "Completed" : visit.scheduledDate)
                            .font(.subheadline)
                    }
                }
            }
            if next != nil {
                Button("More inspections") { Task { await load(reset: false) } }
                    .disabled(loading)
            }
        }
        .officeList()
        .navigationTitle("Assigned inspections")
        .task { await load(reset: true) }
        .refreshable { await load(reset: true) }
    }

    private func load(reset: Bool) async {
        guard !loading, reset || next != nil else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await repository.inspections(after: reset ? nil : next)
            try Task.checkCancellation()
            let existing = Set(visits.map(\.id))
            visits = reset ? page.visits : visits + page.visits.filter { !existing.contains($0.id) }
            next = page.next
            failure = nil
        } catch is CancellationError {
            return
        } catch {
            if reset {
                visits = []
                next = nil
            }
            failure = "Assigned inspections could not be refreshed."
        }
    }
}

private struct TenancyInspectionDetail: View {
    @State var visit: AssignedTenancyInspection
    let repository: any TenancyInspectionServing
    let onSave: (AssignedTenancyInspection) -> Void
    @State private var condition: InspectionFinding?
    @State private var safetyConcerns: InspectionFinding?
    @State private var repairs: InspectionFinding?
    @State private var occurredOn = Date()
    @State private var note = ""
    @State private var saving = false
    @State private var failure: String?

    private static let dublin = TimeZone(identifier: "Europe/Dublin") ?? .gmt

    var body: some View {
        Form {
            Section("Inspection") {
                Text(visit.title).font(.headline)
                Text(visit.propertyCaption)
                LabeledContent("Appointment date", value: visit.scheduledDate)
                if let date = visit.occurredOn {
                    LabeledContent("Completed", value: date)
                }
            }
            if let checklist = visit.checklist {
                Section("Recorded checklist") {
                    LabeledContent("Property condition", value: checklist.condition.title)
                    LabeledContent("Visible safety concerns", value: checklist.safetyConcerns.title)
                    LabeledContent("Repairs needed", value: checklist.repairs.title)
                }
            } else if visit.status == .scheduled {
                Section("Field checklist") {
                    finding("Property condition", selection: $condition)
                    finding("Visible safety concerns", selection: $safetyConcerns)
                    finding("Repairs needed", selection: $repairs)
                    DatePicker("Date inspected", selection: $occurredOn, in: ...Date(), displayedComponents: .date)
                        .environment(\.timeZone, Self.dublin)
                    TextField("Outcome note", text: $note, axis: .vertical)
                    Text("Record what you observed. Leave out personal and contact details.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                .disabled(saving)
                Section {
                    if let failure { Text(failure).foregroundStyle(.red) }
                    Button(saving ? "Saving inspection…" : "Submit inspection") { Task { await submit() } }
                        .disabled(saving || !hasCompleteChecklist || cleanedNote.isEmpty)
                }
            }
            if let photos = repository as? any InspectionPhotoServing {
                InspectionPhotosSection(visit: visit, repository: photos)
            }
        }
        .navigationTitle("Inspection")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var cleanedNote: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasCompleteChecklist: Bool { condition != nil && safetyConcerns != nil && repairs != nil }

    private func finding(_ title: String, selection: Binding<InspectionFinding?>) -> some View {
        Picker(title, selection: selection) {
            Text("Select result").tag(nil as InspectionFinding?)
            ForEach(InspectionFinding.allCases) { item in
                Text(item.title).tag(Optional(item))
            }
        }
    }

    private func submit() async {
        guard !saving, let condition, let safetyConcerns, let repairs, !cleanedNote.isEmpty else { return }
        guard cleanedNote.utf16.count <= 2000 else {
            failure = "Keep the outcome note within 2,000 characters."
            return
        }
        saving = true
        failure = nil
        defer { saving = false }
        let date = ISO8601DateFormatter()
        date.formatOptions = [.withFullDate]
        date.timeZone = Self.dublin
        do {
            if let photos = repository as? any InspectionPhotoServing, let drafts = await photos.photoDrafts(),
               try await drafts.pending(caseId: visit.id, revision: visit.revision) != nil {
                failure = "Upload or discard the pending photo before submitting the inspection."
                return
            }
            let updated = try await repository.submitInspection(InspectionOutcome(
                id: visit.id, expectedRevision: visit.revision, occurredOn: date.string(from: occurredOn),
                note: cleanedNote,
                checklist: .init(condition: condition, safetyConcerns: safetyConcerns, repairs: repairs)
            ))
            visit = updated
            note = ""
            onSave(updated)
        } catch {
            failure = "The inspection could not be confirmed. Retry or return to refresh your assigned visits."
        }
    }
}

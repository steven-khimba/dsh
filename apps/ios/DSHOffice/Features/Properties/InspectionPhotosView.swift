import ImageIO
import PhotosUI
import SwiftUI
import UIKit

struct InspectionPhoto: Codable, Identifiable, Sendable {
    let id: String
    let revision: Int
    let digest: String
    let bytes: Int
    let filename: String
}

private struct InspectionPhotoList: Decodable, Sendable { let photos: [InspectionPhoto] }
private struct InspectionPhotoCase: Encodable, Sendable { let caseId: String }
private struct InspectionPhotoBody: Encodable, Sendable {
    let idempotencyKey: String
    let input: InspectionPhotoUpload
}
private struct InspectionPhotoUpload: Encodable, Sendable {
    let caseId: String
    let expectedRevision: Int
    let expectedDigest: String
    let contentBase64: String
}
private struct InspectionPhotoRequest: Encodable, Sendable {
    let caseId: String
    let documentId: String
    let expectedRevision: Int
    let expectedDigest: String
}
private struct InspectionPhotoContent: Decodable, Sendable {
    let document: InspectionPhoto
    let contentBase64: String
}

protocol InspectionPhotoServing: Sendable {
    func photoDrafts() async -> InspectionPhotoStore?
    func inspectionPhotos(caseId: String) async throws -> [InspectionPhoto]
    func uploadInspectionPhoto(_ data: Data, visit: AssignedTenancyInspection) async throws -> InspectionPhoto
    func inspectionPhotoContent(_ photo: InspectionPhoto, caseId: String) async throws -> Data
}

extension LivePropertyRepository: InspectionPhotoServing {
    func photoDrafts() -> InspectionPhotoStore? { inspectionPhotoStore }

    func inspectionPhotos(caseId: String) async throws -> [InspectionPhoto] {
        let response: InspectionPhotoList = try await photoOperation("list", body: CRMOperationRequest(
            input: InspectionPhotoCase(caseId: caseId)
        ))
        return response.photos
    }

    func uploadInspectionPhoto(_ data: Data, visit: AssignedTenancyInspection) async throws -> InspectionPhoto {
        let digest = ProtectedDocumentStore.digest(data)
        let identity = Data("\(visit.id):\(visit.revision):\(digest)".utf8)
        let uploaded: InspectionPhoto = try await photoOperation("upload", body: InspectionPhotoBody(
            idempotencyKey: "inspection-photo-" + ProtectedDocumentStore.digest(identity),
            input: .init(caseId: visit.id, expectedRevision: visit.revision, expectedDigest: digest,
                         contentBase64: data.base64EncodedString())
        ))
        guard uploaded.digest == digest, uploaded.bytes == data.count else {
            throw InspectionPhotoError.invalidResponse
        }
        return uploaded
    }

    func inspectionPhotoContent(_ photo: InspectionPhoto, caseId: String) async throws -> Data {
        let response: InspectionPhotoContent = try await photoOperation("content", body: CRMOperationRequest(
            input: InspectionPhotoRequest(caseId: caseId, documentId: photo.id,
                                          expectedRevision: photo.revision, expectedDigest: photo.digest)
        ))
        guard response.document.id == photo.id, response.document.revision == photo.revision,
              response.document.digest == photo.digest,
              let data = Data(base64Encoded: response.contentBase64), data.count == photo.bytes,
              data.count <= InspectionPhotoStore.maximumBytes,
              ProtectedDocumentStore.digest(data) == photo.digest else {
            throw InspectionPhotoError.invalidResponse
        }
        return data
    }

    private func photoOperation<Body: Encodable & Sendable, Result: Decodable & Sendable>(
        _ action: String, body: Body
    ) async throws -> Result {
        let token = try await tokens.validAccessToken()
        let envelope: CRMOperationEnvelope<Result> = try await api.post(
            path: "/api/mobile/v1/crm/operations/managed_tenancy.inspections.photo.\(action)",
            body: body, authentication: .bearer(token), organisationId: organisationId
        )
        return envelope.result
    }
}

struct InspectionPhotosSection: View {
    let visit: AssignedTenancyInspection
    let repository: any InspectionPhotoServing
    @State private var photos: [InspectionPhoto] = []
    @State private var draft: Data?
    @State private var picked: PhotosPickerItem?
    @State private var camera = false
    @State private var previewOpen = false
    @State private var image: UIImage?
    @State private var busy = false
    @State private var failure: String?

    var body: some View {
        Section("Inspection photos") {
            if visit.status == .scheduled {
                if let draft {
                    if let image = UIImage(data: draft) {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 160)
                            .accessibilityLabel("Pending inspection photo")
                    }
                    Text("Pending upload on this iPhone.").foregroundStyle(.secondary)
                    Button("Upload pending photo") { Task { await upload(draft) } }.disabled(busy)
                    Button("Discard pending photo", role: .destructive) { Task { await discard() } }.disabled(busy)
                } else {
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button("Take inspection photo") { camera = true }.disabled(busy)
                    }
                    PhotosPicker("Choose inspection photo", selection: $picked, matching: .images)
                        .disabled(busy)
                }
            }
            ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                Button("View inspection photo \(index + 1)") { Task { await view(photo) } }.disabled(busy)
            }
            if busy { ProgressView() }
            if let failure { Text(failure).foregroundStyle(.red) }
            Button("Refresh inspection photos") { Task { await load() } }.disabled(busy)
        }
        .task(id: visit.revision) { await load() }
        .onChange(of: picked) { _, selected in
            guard let selected else { return }
            Task { await importPhoto(selected) }
        }
        .sheet(isPresented: $camera) {
            InspectionCamera { photo in
                camera = false
                guard let photo else { return }
                Task { await stage(photo) }
            }
        }
        .sheet(isPresented: $previewOpen, onDismiss: { image = nil }) {
            if let image {
                NavigationStack {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .accessibilityLabel("Inspection photo")
                        .toolbar { Button("Done") { previewOpen = false } }
                }
            }
        }
    }

    private func load() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        failure = nil
        do {
            if visit.status == .scheduled, let store = await repository.photoDrafts() {
                draft = try await store.pending(caseId: visit.id, revision: visit.revision)
            }
            photos = try await repository.inspectionPhotos(caseId: visit.id)
        } catch {
            photos = []
            failure = "Inspection photos could not be refreshed."
        }
    }

    private func importPhoto(_ selected: PhotosPickerItem) async {
        defer { picked = nil }
        do {
            guard let bytes = try await selected.loadTransferable(type: Data.self),
                  bytes.count <= 25_000_000,
                  let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: 2048,
                  ] as CFDictionary) else { throw InspectionPhotoError.invalidImage }
            await stage(UIImage(cgImage: thumbnail))
        } catch {
            failure = "Choose a supported photo up to 25 MB."
        }
    }

    private func stage(_ image: UIImage) async {
        guard !busy, draft == nil else { return }
        busy = true
        defer { busy = false }
        do {
            guard let store = await repository.photoDrafts(), let jpeg = InspectionPhotoEncoder.encode(image) else {
                throw InspectionPhotoError.invalidImage
            }
            try await store.save(jpeg, caseId: visit.id, revision: visit.revision)
            draft = jpeg
            failure = nil
        } catch {
            failure = "The photo could not be saved to private storage on this iPhone."
        }
    }

    private func upload(_ data: Data) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let uploaded = try await repository.uploadInspectionPhoto(data, visit: visit)
            if let store = await repository.photoDrafts() {
                try await store.discard(caseId: visit.id, revision: visit.revision)
            }
            draft = nil
            photos.removeAll { $0.id == uploaded.id }
            photos.append(uploaded)
            failure = nil
        } catch {
            failure = "Upload could not be confirmed. Retry the pending photo when you have a connection."
        }
    }

    private func discard() async {
        do {
            if let store = await repository.photoDrafts() {
                try await store.discard(caseId: visit.id, revision: visit.revision)
            }
            draft = nil
            failure = nil
        } catch {
            failure = "The pending photo could not be discarded. Try again."
        }
    }

    private func view(_ photo: InspectionPhoto) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let bytes = try await repository.inspectionPhotoContent(photo, caseId: visit.id)
            guard let decoded = UIImage(data: bytes) else { throw InspectionPhotoError.invalidImage }
            image = decoded
            previewOpen = true
            failure = nil
        } catch {
            failure = "The assigned photo is no longer available."
        }
    }
}

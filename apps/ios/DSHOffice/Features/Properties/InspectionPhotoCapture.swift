import SwiftUI
import UIKit

enum InspectionPhotoEncoder {
    @MainActor static func encode(_ source: UIImage) -> Data? {
        let edge = max(source.size.width, source.size.height)
        guard edge.isFinite, edge > 0 else { return nil }
        let scale = min(2048 / edge, 1)
        let size = CGSize(width: max(1, source.size.width * scale), height: max(1, source.size.height * scale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        format.preferredRange = .standard
        let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
            let rect = CGRect(origin: .zero, size: size)
            UIColor.white.setFill()
            context.fill(rect)
            source.draw(in: rect)
        }
        for quality in [CGFloat(0.82), 0.65, 0.50] {
            if let jpeg = image.jpegData(compressionQuality: quality), let data = withoutMetadata(jpeg),
               data.count <= InspectionPhotoStore.maximumBytes { return data }
        }
        return nil
    }

    private static func withoutMetadata(_ data: Data) -> Data? {
        let bytes = [UInt8](data)
        guard bytes.count >= 4, bytes[0] == 0xff, bytes[1] == 0xd8 else { return nil }
        var result = Data([0xff, 0xd8])
        var offset = 2
        while offset + 4 < bytes.count {
            guard bytes[offset] == 0xff else { return nil }
            let marker = bytes[offset + 1]
            if marker == 0xda {
                result.append(contentsOf: bytes[offset...])
                return result
            }
            let length = Int(bytes[offset + 2]) * 256 + Int(bytes[offset + 3])
            let next = offset + 2 + length
            guard length >= 2, next <= bytes.count else { return nil }
            if !((0xe1...0xed).contains(marker) || marker == 0xef || marker == 0xfe) {
                result.append(contentsOf: bytes[offset..<next])
            }
            offset = next
        }
        return nil
    }
}

struct InspectionCamera: UIViewControllerRepresentable {
    let receive: (UIImage?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(receive: receive) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.cameraCaptureMode = .photo
        camera.delegate = context.coordinator
        return camera
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let receive: (UIImage?) -> Void

        init(receive: @escaping (UIImage?) -> Void) { self.receive = receive }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) { receive(info[.originalImage] as? UIImage) }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { receive(nil) }
    }
}

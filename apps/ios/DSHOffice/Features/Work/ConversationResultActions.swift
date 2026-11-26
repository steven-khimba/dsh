import SwiftUI
import UIKit

struct ConversationResultActions: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let item: ConversationTimelineItem
    let result: ConversationResultReference
    let transfer: ConversationResultTransfer

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 8) { buttons }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) { buttons }
                    VStack(alignment: .leading, spacing: 8) { buttons }
                }
            }
        }
        .buttonStyle(.bordered)
        .disabled(transfer.isBusy)
    }

    @ViewBuilder
    private var buttons: some View {
        if LiveDocumentRepository.canPreviewResult(result) {
            Button {
                transfer.start(.preview, item: item)
            } label: {
                Label("Preview", systemImage: "eye")
                    .frame(minHeight: OfficeTheme.minimumTarget)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityIdentifier("work.result.preview")
        }
        Button {
            transfer.start(.export, item: item)
        } label: {
            Label("Save to Files", systemImage: "arrow.down.doc")
                .frame(minHeight: OfficeTheme.minimumTarget)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityIdentifier("work.result.export")
    }
}

struct ConversationResultPicker: UIViewControllerRepresentable {
    let export: DocumentExport
    let onFinish: @MainActor () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onFinish: onFinish) }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forExporting: [export.url], asCopy: true)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_: UIDocumentPickerViewController, context _: Context) {}

    @MainActor
    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onFinish: @MainActor () -> Void

        init(onFinish: @escaping @MainActor () -> Void) { self.onFinish = onFinish }

        func documentPicker(_: UIDocumentPickerViewController, didPickDocumentsAt _: [URL]) { onFinish() }

        func documentPickerWasCancelled(_: UIDocumentPickerViewController) { onFinish() }
    }
}

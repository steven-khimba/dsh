import SwiftUI

struct PlaceholderDirectoryView: View {
    let title: String
    let emptyTitle: String
    let emptyMessage: String

    var body: some View {
        ContentUnavailableView(
            emptyTitle,
            systemImage: "tray",
            description: Text(emptyMessage)
        )
        .navigationTitle(title)
        .background(OfficeTheme.canvas)
        .accessibilityIdentifier("screen.\(title.lowercased())")
    }
}

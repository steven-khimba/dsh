import ImageIO
import SwiftUI

actor PropertyPhotoLoader {
    static let shared = PropertyPhotoLoader()

    private let transport: any HTTPTransport

    init(transport: any HTTPTransport = URLSessionHTTPTransport()) {
        self.transport = transport
    }

    func load(_ url: URL, maximumPixelSize: Int) async throws -> CGImage? {
        guard PropertyPhoto.secureURL(url.absoluteString) != nil else { return nil }
        let request = URLRequest(url: url, timeoutInterval: 20)
        let (data, response) = try await transport.data(for: request, maximumBytes: 20 * 1024 * 1024)
        try Task.checkCancellation()
        guard response.statusCode == 200, response.mimeType?.hasPrefix("image/") == true,
              let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maximumPixelSize,
        ] as CFDictionary
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options)
    }
}

struct PropertyPhotoView: View {
    let url: URL?
    let maximumPixelSize: Int
    var label = "Property photo"
    var contentMode: ContentMode = .fill
    var background = OfficeTheme.accentWash

    @State private var loaded: (url: URL, image: CGImage)?
    @State private var failedURL: URL?

    var body: some View {
        background
            .overlay {
                if let loaded, loaded.url == url {
                    GeometryReader { geometry in
                        Image(loaded.image, scale: 1, label: Text(label))
                            .resizable()
                            .aspectRatio(contentMode: contentMode)
                            .frame(width: geometry.size.width, height: geometry.size.height)
                    }
                } else if url != nil, failedURL != url {
                    ProgressView().accessibilityLabel("Loading photo")
                } else if contentMode == .fit {
                    ContentUnavailableView("Photo unavailable", systemImage: "photo")
                } else {
                    OfficeIcon(systemImage: "house")
                }
            }
            .clipShape(.rect(cornerRadius: OfficeTheme.controlRadius))
            .task(id: url) {
                guard loaded?.url != url else { return }
                loaded = nil
                failedURL = nil
                guard let url else { return }
                let image = try? await PropertyPhotoLoader.shared.load(url, maximumPixelSize: maximumPixelSize)
                guard !Task.isCancelled else { return }
                if let image {
                    loaded = (url, image)
                } else {
                    failedURL = url
                }
            }
    }
}

struct PropertyPhotoGallery: View {
    let photos: [PropertyPhoto]

    @State private var selection = 0
    @State private var showingViewer = false

    var body: some View {
        VStack(spacing: 0) {
            preview
            if photos.count > 1 {
                Button { showingViewer = true } label: {
                    Label("Browse all \(photos.count) photos", systemImage: "photo.on.rectangle.angled")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(OfficeTheme.accent)
                .padding(.horizontal, 12)
            }
        }
        .fullScreenCover(isPresented: $showingViewer) {
            VStack(spacing: 0) {
                Button {
                    showingViewer = false
                } label: {
                    Image(systemName: "xmark")
                        .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                }
                .accessibilityLabel("Close photo gallery")
                .frame(maxWidth: .infinity, alignment: .trailing)
                .overlay { position.allowsHitTesting(false) }
                .padding(.horizontal, OfficeTheme.pageMargin)

                pages(fullScreen: true)
                if photos.count > 1 { viewerControls }
            }
            .background { Color.black.ignoresSafeArea() }
            .foregroundStyle(.white)
            .preferredColorScheme(.dark)
        }
    }

    private var preview: some View {
        pages(fullScreen: false)
            .aspectRatio(3.0 / 2, contentMode: .fit)
            .overlay(alignment: .bottomTrailing) {
                HStack(spacing: 8) {
                    if photos.count > 1 { position }
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(.black.opacity(0.76), in: Capsule())
                .padding(10)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
    }

    private var viewerControls: some View {
        HStack(spacing: 0) {
            stepButton("Previous photo", icon: "chevron.backward", offset: -1)
            Spacer()
            stepButton("Next photo", icon: "chevron.forward", offset: 1)
        }
        .padding(.horizontal, OfficeTheme.pageMargin)
    }

    private func stepButton(_ title: String, icon: String, offset: Int) -> some View {
        let index = selection + offset
        return Button {
            guard photos.indices.contains(index) else { return }
            withAnimation { selection = index }
        } label: {
            Image(systemName: icon)
                .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(title)
        .disabled(!photos.indices.contains(index))
    }

    private var position: some View {
        Text("\(selection + 1) of \(photos.count)")
            .monospacedDigit()
    }

    private func pages(fullScreen: Bool) -> some View {
        TabView(selection: $selection) {
            ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                let image = PropertyPhotoView(
                    url: photo.url,
                    maximumPixelSize: fullScreen ? 2_400 : 1_400,
                    label: photo.label,
                    contentMode: fullScreen ? .fit : .fill,
                    background: fullScreen ? .clear : OfficeTheme.accentWash
                )
                Group {
                    if fullScreen {
                        image
                    } else {
                        Button {
                            selection = index
                            showingViewer = true
                        } label: {
                            image.accessibilityHidden(true)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Open photo \(index + 1) of \(photos.count)")
                        .accessibilityHint(Text(photo.label))
                    }
                }
                .tag(index)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
    }
}

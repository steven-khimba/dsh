import SwiftUI

struct PropertiesView: View {
    @Bindable var model: PropertiesModel

    var body: some View {
        Group {
            if model.showsEmptyState {
                ContentUnavailableView.search(text: model.query)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    if model.showsSearchProgress {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Searching properties…")
                                .foregroundStyle(OfficeTheme.secondaryText)
                        }
                        .frame(minHeight: OfficeTheme.minimumTarget)
                        .accessibilityElement(children: .combine)
                    }
                    ForEach(model.displayedProperties) { property in
                        NavigationLink {
                            PropertyDetailView(model: PropertyDetailModel(
                                id: property.id,
                                repository: model.repository
                            ))
                        } label: {
                            PropertyRow(property: property)
                        }
                    }
                    if model.nextCursor != nil {
                        Button("Load more") { Task { await model.load(reset: false) } }
                            .disabled(model.isLoading)
                    }
                    if let failure = model.failure {
                        Text(failure).foregroundStyle(.red)
                        Button("Try again") { Task { await model.retryLoad() } }
                    }
                }
                .officeList()
            }
        }
        .background(OfficeTheme.canvas)
        .overlay {
            if model.isLoading, model.displayedProperties.isEmpty, !model.showsSearchProgress {
                ProgressView().accessibilityLabel("Loading properties")
            }
        }
        .navigationTitle("Properties")
        .searchable(text: $model.query, prompt: "Search properties")
        .task(id: model.query) {
            if model.shouldDebounceSearch {
                do { try await Task.sleep(for: .milliseconds(250)) }
                catch { return }
            }
            await model.load()
        }
    }
}

private struct PropertyRow: View {
    let property: PropertyRecord
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            PropertyPhotoView(url: property.coverPhotoURL, maximumPixelSize: 360)
                .frame(width: 88, height: 84)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(property.title).font(.headline).foregroundStyle(OfficeTheme.primaryText)
                if !property.address.isEmpty, property.address != property.title {
                    Text(property.address).font(.subheadline).foregroundStyle(OfficeTheme.secondaryText)
                }
                if let price = property.priceDisplay {
                    Text(price).font(.subheadline.weight(.semibold)).foregroundStyle(OfficeTheme.primaryText)
                }
                if let status = property.status {
                    Text(status.replacingOccurrences(of: "_", with: " ").capitalized)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(OfficeTheme.accent)
                }
            }
        }
        .padding(.vertical, 6)
        .frame(minHeight: OfficeTheme.minimumTarget)
        .accessibilityElement(children: .combine)
    }
}

struct PropertyDetailView: View {
    @State private var model: PropertyDetailModel

    init(model: PropertyDetailModel) {
        _model = State(initialValue: model)
    }

    var body: some View {
        Group {
            if let property = model.property {
                PropertyFactsView(property: property)
            } else if let failure = model.failure {
                ContentUnavailableView {
                    Label("Unable to load property", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure)
                } actions: {
                    Button("Try again") { Task { await model.load() } }
                }
            } else {
                ProgressView().accessibilityLabel("Loading property")
            }
        }
        .task { if model.property == nil { await model.load() } }
    }
}

struct PropertyFactsView: View {
    let property: PropertyRecord

    var body: some View {
        let photos = property.galleryPhotos
        let listing = PropertyPhoto.secureURL(property.sourceUrl)
        List {
            if !photos.isEmpty || listing != nil {
                Section("Photos") {
                    if !photos.isEmpty {
                        PropertyPhotoGallery(photos: photos)
                            .listRowInsets(EdgeInsets())
                    }
                    if let listing {
                        Link(destination: listing) {
                            Label("View photos on the original listing", systemImage: "arrow.up.right")
                                .frame(minHeight: OfficeTheme.minimumTarget)
                        }
                        .accessibilityHint("Opens the listing website")
                    }
                }
            }
            Section("Overview") {
                OfficeFactRow(label: "Address", value: property.address)
                if let price = property.priceDisplay { OfficeFactRow(label: "Price", value: price) }
                if let status = property.status { OfficeFactRow(
                    label: "Status", value: status.replacingOccurrences(of: "_", with: " ").capitalized
                ) }
            }
            Section("Facts") {
                if let category = property.category { OfficeFactRow(label: "Category", value: category.capitalized) }
                if let subtype = property.subtype { OfficeFactRow(label: "Type", value: subtype.capitalized) }
                if let bedrooms = property.bedrooms { OfficeFactRow(label: "Bedrooms", value: String(bedrooms)) }
                if let bathrooms = property.bathrooms { OfficeFactRow(label: "Bathrooms", value: String(bathrooms)) }
                if let area = property.buildingAreaSquareMetres {
                    OfficeFactRow(label: "Building area", value: "\(area.formatted()) m²")
                }
            }
            Section {
                Text("Property details are read only.")
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .officeList()
        .navigationTitle(property.title)
    }
}

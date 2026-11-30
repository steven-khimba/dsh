import Foundation

struct OfficeCapabilities: Equatable, Sendable {
    let agencyExperience: Bool
    let propertiesEnabled: Bool
    let peopleEnabled: Bool

    static let generalWorkspace = OfficeCapabilities(
        agencyExperience: false,
        propertiesEnabled: false,
        peopleEnabled: false
    )

    static let agencyFixture = OfficeCapabilities(
        agencyExperience: true,
        propertiesEnabled: true,
        peopleEnabled: true
    )
}

enum PrimaryDestination: String, CaseIterable, Hashable, Identifiable, Sendable {
    case today
    case properties
    case people
    case more
    case work

    var id: Self { self }

    var title: String {
        switch self {
        case .today: "Today"
        case .properties: "Properties"
        case .people: "People"
        case .more: "More"
        case .work: "Chat"
        }
    }

    var systemImage: String {
        switch self {
        case .today: "sun.max"
        case .properties: "house"
        case .people: "person.2"
        case .more: "ellipsis"
        case .work: "bubble.left.and.bubble.right"
        }
    }
}

extension AppRoute {
    var destination: PrimaryDestination {
        switch self {
        case .conversation: .work
        }
    }
}

extension OfficeCapabilities {
    var primaryDestinations: [PrimaryDestination] {
        if agencyExperience {
            return [
                .today,
                .work,
                propertiesEnabled ? .properties : nil,
                peopleEnabled ? .people : nil,
                .more,
            ].compactMap { $0 }
        }

        return [
            propertiesEnabled ? .properties : nil,
            .work,
            .more,
        ].compactMap { $0 }
    }
}

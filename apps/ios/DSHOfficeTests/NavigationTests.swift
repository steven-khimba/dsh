@testable import DSHOffice
import XCTest

final class NavigationTests: XCTestCase {
    func testAgencyNavigationIncludesChatNextToToday() {
        XCTAssertEqual(OfficeCapabilities.agencyFixture.primaryDestinations, [
            .today, .work, .properties, .people, .more,
        ])
    }

    func testUnavailableAgencyFeaturesAreOmitted() {
        let capabilities = OfficeCapabilities(
            agencyExperience: true,
            propertiesEnabled: false,
            peopleEnabled: false
        )

        XCTAssertEqual(capabilities.primaryDestinations, [.today, .work, .more])
    }

    func testGeneralWorkspaceUsesItsAuthorisedHome() {
        XCTAssertEqual(OfficeCapabilities.generalWorkspace.primaryDestinations, [.work, .more])
        XCTAssertEqual(OfficeCapabilities(
            agencyExperience: false,
            propertiesEnabled: true,
            peopleEnabled: false
        ).primaryDestinations, [.properties, .work, .more])
    }

    @MainActor
    func testCapabilityLossSelectsAnAvailableDestination() {
        let model = AppModel(capabilities: .agencyFixture)
        model.selectedDestination = .people

        model.apply(capabilities: .generalWorkspace)

        XCTAssertEqual(model.selectedDestination, .work)
    }
}

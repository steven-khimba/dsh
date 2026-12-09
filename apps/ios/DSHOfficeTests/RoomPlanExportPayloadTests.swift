@testable import DSHOffice
import Foundation
import XCTest

final class RoomPlanExportPayloadTests: XCTestCase {
    private let roomIdentifier = UUID()

    private func payload(
        bytes: Data,
        label: String = "1 Main Street, Dublin"
    ) throws -> RoomPlanExportPayload {
        try RoomPlanExportPayload(
            propertyLabel: label,
            roomIdentifier: roomIdentifier,
            exportTo: { url in try bytes.write(to: url) }
        )
    }

    func testPayloadCarriesExportedBytesDigestAndPinnedFilename() throws {
        let bytes = Data("fake-usdz-bytes".utf8)
        let payload = try self.payload(bytes: bytes)
        XCTAssertEqual(payload.data, bytes)
        XCTAssertEqual(payload.digest, ProtectedDocumentStore.digest(bytes))
        XCTAssertEqual(
            payload.filename,
            "RoomPlan-1-Main-Street-Dublin-\(roomIdentifier.uuidString.lowercased()).usdz"
        )
    }

    func testEmptyExportIsRejected() {
        XCTAssertThrowsError(try payload(bytes: Data())) { error in
            XCTAssertEqual(String(describing: error), "invalidSize")
        }
    }

    func testOversizeExportIsRejected() {
        let oversize = Data(count: RoomPlanExportPayload.maximumBytes + 1)
        XCTAssertThrowsError(try payload(bytes: oversize)) { error in
            XCTAssertEqual(String(describing: error), "invalidSize")
        }
    }

    func testSafeLabelFallsBackForBlankLabels() {
        XCTAssertEqual(RoomPlanExportPayload.safeLabel("   "), "Property")
        XCTAssertEqual(RoomPlanExportPayload.safeLabel("Apt 4 — The Crescent"), "Apt-4-The-Crescent")
    }
}

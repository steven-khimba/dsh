@testable import DSHOffice
import Foundation
import XCTest

final class CRMPayloadDecodingTests: XCTestCase {
    func testPropertySummaryUsesAddressWhenTitleIsAbsent() throws {
        let data = Data(#"""
        {"result":{"properties":[{"id":"property-1","revision":3,"address":"1 Main Street"}],"next":null}}
        """#.utf8)

        let envelope = try JSONDecoder().decode(CRMOperationEnvelope<PropertyPageResult>.self, from: data)

        XCTAssertEqual(envelope.result.properties.first?.title, "1 Main Street")
    }

    func testPeopleDirectoryDecodesCanonicalPersonWithoutATopLevelName() throws {
        let data = Data(#"""
        {"result":{"records":[{
          "id":"person-1","kind":"person","revision":4,"archivedAt":null,
          "data":{
            "displayName":"Ada Lovelace",
            "emails":[{"value":"ada@example.test","label":"Work","preferred":true}],
            "telephones":[],"addresses":[]
          }
        }],"nextCursor":"next-1"}}
        """#.utf8)

        let envelope = try JSONDecoder().decode(CRMOperationEnvelope<PeopleDirectoryResult>.self, from: data)

        XCTAssertEqual(envelope.result.records.first?.name, "Ada Lovelace")
        XCTAssertEqual(envelope.result.records.first?.data.emails?.first?.value, "ada@example.test")
        XCTAssertEqual(envelope.result.nextCursor, "next-1")
    }

    func testPartyDirectoryUsesTradingNameLegalNameAndGroupName() throws {
        let data = Data(#"""
        {"result":{"records":[
          {"id":"org-1","kind":"organisation","revision":1,"data":{"legalName":"Cedar Ltd","tradingName":"Cedar"}},
          {"id":"org-2","kind":"organisation","revision":2,"data":{"legalName":"Birch Ltd","tradingName":null}},
          {"id":"group-1","kind":"party_group","revision":1,"data":{"name":"Joint buyers"}}
        ],"nextCursor":null}}
        """#.utf8)

        let envelope = try JSONDecoder().decode(CRMOperationEnvelope<PeopleDirectoryResult>.self, from: data)

        XCTAssertEqual(envelope.result.records.map(\.name), ["Cedar", "Birch Ltd", "Joint buyers"])
    }

    func testPartyDetailDecodesCanonicalAndLegacyNames() throws {
        let data = Data(#"""
        {"result":{
          "record":{"id":"person-1","kind":"person","revision":4,"data":{"displayName":"Ada Lovelace"}},
          "linkedParties":[{"id":"group-1","kind":"party_group","name":"Joint buyers","archivedAt":null}]
        }}
        """#.utf8)
        let legacy = Data(#"""
        {"id":"person-2","kind":"person","revision":1,"name":"Grace Hopper","data":{}}
        """#.utf8)

        let envelope = try JSONDecoder().decode(CRMOperationEnvelope<PartyDetailResult>.self, from: data)

        XCTAssertEqual(envelope.result.record.name, "Ada Lovelace")
        XCTAssertEqual(envelope.result.linkedParties.first?.name, "Joint buyers")
        XCTAssertEqual(try JSONDecoder().decode(PartyRecord.self, from: legacy).name, "Grace Hopper")
    }

    func testStaffDefaultsMissingRolesToEmpty() throws {
        let data = Data(#"""
        {"id":"staff-1","name":"Ada","email":null,"phone":null}
        """#.utf8)

        let staff = try JSONDecoder().decode(StaffMember.self, from: data)

        XCTAssertEqual(staff.roles, [])
    }
}

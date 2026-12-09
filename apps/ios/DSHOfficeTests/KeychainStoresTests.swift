@testable import DSHOffice
import Foundation
import Security
import XCTest

/// In-memory SecItem fake keyed by service|account. `raceOnNextAdd`
/// simulates a concurrent writer landing between update-miss and add.
private final class FakeKeychainItemOperator: KeychainItemOperating, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]
    var raceOnNextAdd = false
    var competitorData: Data?

    private func key(for query: [String: Any]) -> String {
        let service = query[kSecAttrService as String] as? String ?? "?"
        let account = query[kSecAttrAccount as String] as? String ?? "?"
        return "\(service)|\(account)"
    }

    func seed(_ data: Data, service: String, account: String) {
        lock.lock(); defer { lock.unlock() }
        storage["\(service)|\(account)"] = data
    }

    func copyMatching(_ query: [String: Any]) -> (OSStatus, CFTypeRef?) {
        lock.lock(); defer { lock.unlock() }
        guard let data = storage[key(for: query)] else { return (errSecItemNotFound, nil) }
        return (errSecSuccess, data as CFTypeRef)
    }

    func add(_ item: [String: Any]) -> OSStatus {
        lock.lock(); defer { lock.unlock() }
        let itemKey = key(for: item)
        if raceOnNextAdd, let competitorData {
            raceOnNextAdd = false
            storage[itemKey] = competitorData
            return errSecDuplicateItem
        }
        if storage[itemKey] != nil { return errSecDuplicateItem }
        guard let data = item[kSecValueData as String] as? Data else { return errSecParam }
        storage[itemKey] = data
        return errSecSuccess
    }

    func update(_ query: [String: Any], _ attributes: [String: Any]) -> OSStatus {
        lock.lock(); defer { lock.unlock() }
        let itemKey = key(for: query)
        guard storage[itemKey] != nil else { return errSecItemNotFound }
        if let data = attributes[kSecValueData as String] as? Data { storage[itemKey] = data }
        return errSecSuccess
    }

    func delete(_ query: [String: Any]) -> OSStatus {
        lock.lock(); defer { lock.unlock() }
        return storage.removeValue(forKey: key(for: query)) == nil ? errSecItemNotFound : errSecSuccess
    }
}

private func sampleSession(accessToken: String = "access-1") -> NativeSession {
    NativeSession(
        accessToken: accessToken, refreshToken: "refresh-1",
        accessExpiresAt: 4102444800, refreshExpiresAt: 4102444800, deviceId: "device-1"
    )
}

final class KeychainNativeSessionStoreTests: XCTestCase {
    private func makeStore(
        _ keychain: FakeKeychainItemOperator
    ) -> KeychainNativeSessionStore {
        KeychainNativeSessionStore(service: "test.service", account: "session", keychain: keychain)
    }

    func testSaveLoadDeleteRoundTrip() throws {
        let keychain = FakeKeychainItemOperator()
        let store = makeStore(keychain)
        XCTAssertNil(try store.load())
        try store.save(sampleSession())
        XCTAssertEqual(try store.load(), sampleSession())
        try store.save(sampleSession(accessToken: "access-2"))
        XCTAssertEqual(try store.load(), sampleSession(accessToken: "access-2"))
        try store.delete()
        XCTAssertNil(try store.load())
        XCTAssertNoThrow(try store.delete())
    }

    func testSaveWinsDuplicateRaceAgainstConcurrentWriter() throws {
        let keychain = FakeKeychainItemOperator()
        keychain.competitorData = JSONEncoder().encodeOrEmpty(sampleSession(accessToken: "competitor"))
        keychain.raceOnNextAdd = true
        let store = makeStore(keychain)
        try store.save(sampleSession())
        XCTAssertEqual(try store.load(), sampleSession())
    }

    func testLoadRejectsCorruptData() {
        let keychain = FakeKeychainItemOperator()
        keychain.seed(Data("not-json".utf8), service: "test.service", account: "session")
        let store = makeStore(keychain)
        XCTAssertThrowsError(try store.load()) { error in
            XCTAssertEqual(error as? NativeSessionStoreError, .invalidData)
        }
    }
}

final class KeychainProtectedKeyStoreTests: XCTestCase {
    private func makeStore(
        _ keychain: FakeKeychainItemOperator
    ) -> KeychainProtectedKeyStore {
        KeychainProtectedKeyStore(service: "test.service", account: "vault-key", keychain: keychain)
    }

    func testLoadOrCreateReturnsSameKeyAcrossCalls() throws {
        let store = makeStore(FakeKeychainItemOperator())
        let first = try store.loadOrCreateKey()
        XCTAssertEqual(first.count, 32)
        XCTAssertEqual(try store.loadOrCreateKey(), first)
    }

    func testLoadOrCreateReturnsCompetitorKeyWhenCreateRaces() throws {
        let keychain = FakeKeychainItemOperator()
        let competitorKey = Data(repeating: 7, count: 32)
        keychain.competitorData = competitorKey
        keychain.raceOnNextAdd = true
        let store = makeStore(keychain)
        XCTAssertEqual(try store.loadOrCreateKey(), competitorKey)
    }

    func testLoadRejectsWrongLengthKey() {
        let keychain = FakeKeychainItemOperator()
        keychain.seed(Data(count: 16), service: "test.service", account: "vault-key")
        let store = makeStore(keychain)
        XCTAssertThrowsError(try store.loadOrCreateKey()) { error in
            XCTAssertEqual(error as? ProtectedKeyStoreError, .invalidKey)
        }
    }
}

private extension JSONEncoder {
    func encodeOrEmpty<T: Encodable>(_ value: T) -> Data {
        // Competitor payload for the race test; encoding a plain struct cannot fail.
        (try? encode(value)) ?? Data()
    }
}

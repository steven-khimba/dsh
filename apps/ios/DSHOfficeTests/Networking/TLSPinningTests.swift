@testable import DSHOffice
import Foundation
import XCTest

/// Pins were captured from the live *.khimba.ai chain on 2026-12-10
/// (openssl s_client -showcerts); expected values are the OpenSSL-computed
/// SPKI SHA-256 pins for the same certificates.
final class TLSPinningTests: XCTestCase {
  private func certificate(derBase64Parts: [String]) throws -> SecCertificate {
    let data = try XCTUnwrap(Data(base64Encoded: derBase64Parts.joined()))
    return try XCTUnwrap(SecCertificateCreateWithData(nil, data as CFData))
  }

  func testLeafSPKIPinMatchesOpenSSL() throws {
    let cert = try certificate(derBase64Parts: Self.leafDER)
    XCTAssertEqual(TLSPinningPolicy.spkiPin(for: cert), "QUMra7RnVMoqiKU9T7Px2Jm9pvTPipMsiY1iIs15sFY=")
  }

  func testIntermediateSPKIPinMatchesOpenSSL() throws {
    let cert = try certificate(derBase64Parts: Self.intermediateDER)
    XCTAssertEqual(TLSPinningPolicy.spkiPin(for: cert), "kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4=")
  }

  func testRootSPKIPinMatchesOpenSSL() throws {
    let cert = try certificate(derBase64Parts: Self.rootDER)
    XCTAssertEqual(TLSPinningPolicy.spkiPin(for: cert), "mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=")
  }

  func testMatchesAnyPinnedChainKey() {
    XCTAssertTrue(TLSPinningPolicy.matches(chainPins: ["bogus", "QUMra7RnVMoqiKU9T7Px2Jm9pvTPipMsiY1iIs15sFY="]))
    XCTAssertTrue(TLSPinningPolicy.matches(chainPins: ["kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4="]))
    XCTAssertFalse(TLSPinningPolicy.matches(chainPins: ["bogus"]))
    XCTAssertFalse(TLSPinningPolicy.matches(chainPins: []))
  }

  func testPinnedHosts() {
    XCTAssertTrue(TLSPinningPolicy.isPinnedHost("reagent.khimba.ai"))
    XCTAssertTrue(TLSPinningPolicy.isPinnedHost("staging.khimba.ai"))
    XCTAssertTrue(TLSPinningPolicy.isPinnedHost("khimba.ai"))
    XCTAssertFalse(TLSPinningPolicy.isPinnedHost("evilkhimba.ai"))
    XCTAssertFalse(TLSPinningPolicy.isPinnedHost("khimba.ai.evil.com"))
    XCTAssertFalse(TLSPinningPolicy.isPinnedHost("example.com"))
  }

  private static let leafDER: [String] = [
      "MIIDmTCCAz+gAwIBAgIRANEsyxcEE8aME3sdgQH0fFQwCgYIKoZIzj0EAwIwOzELMAkGA1UEBhMC",
      "VVMxHjAcBgNVBAoTFUdvb2dsZSBUcnVzdCBTZXJ2aWNlczEMMAoGA1UEAxMDV0UxMB4XDTI2MTEx",
      "MDE0MDQwMFoXDTI3MDIwODE1MDM1N1owFDESMBAGA1UEAxMJa2hpbWJhLmFpMFkwEwYHKoZIzj0C",
      "AQYIKoZIzj0DAQcDQgAE6O58OtT4GJbZf05/wPSgF3bUHogjsqUbyR6bMAfDq+RkxUsEkW+7VEF5",
      "6I1ZxDc7Vp1kMtjykv2wAbf61aQj76OCAkkwggJFMA4GA1UdDwEB/wQEAwIHgDATBgNVHSUEDDAK",
      "BggrBgEFBQcDATAMBgNVHRMBAf8EAjAAMB0GA1UdDgQWBBSj8OU3I+2B89d1ui/ylnwIBNBPaDAf",
      "BgNVHSMEGDAWgBSQd5I1Z8T/qMyp5nvZgHl7zJP5ODA1BggrBgEFBQcBAQQpMCcwJQYIKwYBBQUH",
      "MAKGGWh0dHA6Ly9pLnBraS5nb29nL3dlMS5jcnQwPAYDVR0RBDUwM4IJa2hpbWJhLmFpghFyZWFn",
      "ZW50LmtoaW1iYS5haYITKi5yZWFnZW50LmtoaW1iYS5haTATBgNVHSAEDDAKMAgGBmeBDAECATA2",
      "BgNVHR8ELzAtMCugKaAnhiVodHRwOi8vYy5wa2kuZ29vZy93ZTEvQjBxakthUXB6cjguY3JsMIIB",
      "DAYKKwYBBAHWeQIEAgSB/QSB+gD4AHYATGPcmOWcHauI9h6KPd6uj6tEozd7X5uUw/uhnPzBviYA",
      "AAGhxfzLWwAABAMARzBFAiEA/hKKqfikTz1FUPGaJRkb6okUPGIrGxhOivtCKW6vaS4CIBvgt+rK",
      "+QPvdigK8G4APWkoUJ9ceGnKHb0TxaHwJdqNAH4AROgi/CurDpLu0On61pZkYCd20Bdg4IkFCckj",
      "obA/w38AAAGhxfzLbAAIAAAFABpiPd4EAwBHMEUCIQD/7YZu139poPesUZX2nHYdatq2ZBQZ5Egv",
      "KIoxyU16WwIgChKfqNnAhrtCMEJ6St93DfPCQKrwobo86Q7RnEfBKCYwCgYIKoZIzj0EAwIDSAAw",
      "RQIhAPMX1T9//5FYVv/xHSuDgKlrURbUjeFcPv3eu4l4T9v6AiB4s3uHinCG+vgHCtChM9SKvrUR",
      "Cqw5ornqSC9QPKKP2A==",
  ]

  private static let intermediateDER: [String] = [
      "MIICnzCCAiWgAwIBAgIQf/MZd5csIkp2FV0TttaF4zAKBggqhkjOPQQDAzBHMQswCQYDVQQGEwJV",
      "UzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEUMBIGA1UEAxMLR1RTIFJvb3Qg",
      "UjQwHhcNMjMxMjEzMDkwMDAwWhcNMjkwMjIwMTQwMDAwWjA7MQswCQYDVQQGEwJVUzEeMBwGA1UE",
      "ChMVR29vZ2xlIFRydXN0IFNlcnZpY2VzMQwwCgYDVQQDEwNXRTEwWTATBgcqhkjOPQIBBggqhkjO",
      "PQMBBwNCAARvzTr+Z1dHTCEDhUDCR127WEcPQMFcF4XGGTfn1XzthkubgdnXGhOlCgP4mMTG6J7/",
      "EFmPLCaY9eYmJbsPAvpWo4H+MIH7MA4GA1UdDwEB/wQEAwIBhjAdBgNVHSUEFjAUBggrBgEFBQcD",
      "AQYIKwYBBQUHAwIwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQUkHeSNWfE/6jMqeZ72YB5",
      "e8yT+TgwHwYDVR0jBBgwFoAUgEzW63T/STaj1dj8tT7FavCUHYwwNAYIKwYBBQUHAQEEKDAmMCQG",
      "CCsGAQUFBzAChhhodHRwOi8vaS5wa2kuZ29vZy9yNC5jcnQwKwYDVR0fBCQwIjAgoB6gHIYaaHR0",
      "cDovL2MucGtpLmdvb2cvci9yNC5jcmwwEwYDVR0gBAwwCjAIBgZngQwBAgEwCgYIKoZIzj0EAwMD",
      "aAAwZQIxAOcCq1HW90OVznX+0RGU1cxAQXomvtgM8zItPZCuFQ8jSBJSjz5keROv9aYsAm5VsQIw",
      "JonMaAFi54mrfhfoFNZEfuNMSQ6/bIBiNLiyoX46FohQvKeIoJ99cx7sUkFN7uJW",
  ]

  private static let rootDER: [String] = [
      "MIIDejCCAmKgAwIBAgIQf+UwvzMTQ77dghYQST2KGzANBgkqhkiG9w0BAQsFADBXMQswCQYDVQQG",
      "EwJCRTEZMBcGA1UEChMQR2xvYmFsU2lnbiBudi1zYTEQMA4GA1UECxMHUm9vdCBDQTEbMBkGA1UE",
      "AxMSR2xvYmFsU2lnbiBSb290IENBMB4XDTIzMTExNTAzNDMyMVoXDTI4MDEyODAwMDA0MlowRzEL",
      "MAkGA1UEBhMCVVMxIjAgBgNVBAoTGUdvb2dsZSBUcnVzdCBTZXJ2aWNlcyBMTEMxFDASBgNVBAMT",
      "C0dUUyBSb290IFI0MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE83Rzp2iLYK5DuDXFgTB7S0md+8Fh",
      "zubeRr1r1WEYNa5A3XP3iZEwWus87oV8okB2O6nGuEfYKueSkWpz6bFyOZ8pn6KY019eWIZlD6GE",
      "ZQbR3IvJx3PIjGov5cSr0R2Ko4H/MIH8MA4GA1UdDwEB/wQEAwIBhjAdBgNVHSUEFjAUBggrBgEF",
      "BQcDAQYIKwYBBQUHAwIwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUgEzW63T/STaj1dj8tT7F",
      "avCUHYwwHwYDVR0jBBgwFoAUYHtmGkUNl8qJUC99BM00qP/8/UswNgYIKwYBBQUHAQEEKjAoMCYG",
      "CCsGAQUFBzAChhpodHRwOi8vaS5wa2kuZ29vZy9nc3IxLmNydDAtBgNVHR8EJjAkMCKgIKAehhxo",
      "dHRwOi8vYy5wa2kuZ29vZy9yL2dzcjEuY3JsMBMGA1UdIAQMMAowCAYGZ4EMAQIBMA0GCSqGSIb3",
      "DQEBCwUAA4IBAQAYQrsPBtYDh5bjP2OBDwmkoWhIDDkic574y04tfzHpn+cJodI2D4SseesQ6bDr",
      "arZ7C30ddLibZatoKiws3UL9xnELz4ct92vID24FfVbiI1hY+SW6FoVHkNeWIP0GCbaM4C6uVdF5",
      "dTUsMVs/ZbzNnIdCp5Gxmx5ejvEau8otR/CskGN+hr/W5GvT1tMBjgWKZ1i4//emhA1JG1BbPzoL",
      "JQvyEotc03lXjTaCzv8mEbep8RqZ7a2CPsgRbuvTPBwcOMBBmuFeU88+FSBX6+7iP0il8b4Z0QFq",
      "IwwMHfs/L6K1vepuoxtGzi4CZ68zJpiq1UvSqTbFJjtbD4seiMHl",
  ]
}

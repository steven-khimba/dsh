import CryptoKit
import Foundation

/// Certificate pinning for bearer-token traffic to the DSH Office origins.
///
/// Pins are base64 SHA-256 hashes of the SubjectPublicKeyInfo (SPKI) of the
/// chain Cloudflare presents for *.khimba.ai (Google Trust Services):
/// the current leaf, the WE1 intermediate, and the GTS Root R4 backup.
/// Any presented-chain key matching any pin is accepted, so leaf renewal
/// (same intermediate/root) and intermediate rotation (same root) do not
/// break the app; a CA change requires an app update with new pins.
/// Refresh the pins from the live chain (`openssl s_client -showcerts`)
/// before the intermediate or root pins approach expiry.
enum TLSPinningPolicy {
  static let spkiPins: Set<String> = [
    // Leaf EC P-256 (CN=khimba.ai, issued 2026-11-10, expires 2027-02-08)
    "QUMra7RnVMoqiKU9T7Px2Jm9pvTPipMsiY1iIs15sFY=",
    // Intermediate WE1 EC P-256 (expires 2029-02-20)
    "kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4=",
    // Root GTS Root R4 EC P-384 backup (expires 2028-01-28)
    "mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=",
  ]

  static func isPinnedHost(_ host: String) -> Bool {
    host == "khimba.ai" || host.hasSuffix(".khimba.ai")
  }

  static func matches(chainPins: [String]) -> Bool {
    chainPins.contains { spkiPins.contains($0) }
  }

  static func chainPins(_ trust: SecTrust) -> [String] {
    guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate] else { return [] }
    return chain.compactMap(spkiPin(for:))
  }

  /// Base64 SHA-256 of the certificate's SubjectPublicKeyInfo DER.
  /// `SecKeyCopyExternalRepresentation` returns the raw public key
  /// (X9.62 point for EC, PKCS#1 DER for RSA), so the SPKI wrapper is
  /// rebuilt from the key type and size.
  static func spkiPin(for certificate: SecCertificate) -> String? {
    guard let key = SecCertificateCopyKey(certificate),
      let rawKey = SecKeyCopyExternalRepresentation(key, nil) as Data?,
      let attributes = SecKeyCopyAttributes(key) as? [CFString: Any],
      let keyType = attributes[kSecAttrKeyType] as? String,
      let keySize = attributes[kSecAttrKeySizeInBits] as? Int,
      let spki = subjectPublicKeyInfo(keyType: keyType, keySizeInBits: keySize, rawKey: [UInt8](rawKey))
    else { return nil }
    return Data(SHA256.hash(data: spki)).base64EncodedString()
  }

  static func subjectPublicKeyInfo(keyType: String, keySizeInBits: Int, rawKey: [UInt8]) -> [UInt8]? {
    let algorithm: [UInt8]
    if keyType == kSecAttrKeyTypeEC as String {
      let curveOID: [UInt8]
      switch keySizeInBits {
      case 256: curveOID = [0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07]
      case 384: curveOID = [0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x22]
      case 521: curveOID = [0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x23]
      default: return nil
      }
      // OID 1.2.840.10045.2.1 (ecPublicKey) + curve OID
      algorithm = derEncode(tag: 0x30, content: [0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01] + curveOID)
    } else if keyType == kSecAttrKeyTypeRSA as String {
      // OID 1.2.840.113549.1.1.1 (rsaEncryption) + NULL parameters
      let rsaEncryptionOID: [UInt8] = [
        0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01,
      ]
      algorithm = derEncode(tag: 0x30, content: rsaEncryptionOID + [0x05, 0x00])
    } else {
      return nil
    }
    return derEncode(tag: 0x30, content: algorithm + derEncode(tag: 0x03, content: [0x00] + rawKey))
  }

  private static func derEncode(tag: UInt8, content: [UInt8]) -> [UInt8] {
    var encoded: [UInt8] = [tag]
    let length = content.count
    if length < 0x80 {
      encoded.append(UInt8(length))
    } else {
      var lengthBytes: [UInt8] = []
      var remaining = length
      while remaining > 0 {
        lengthBytes.insert(UInt8(remaining & 0xFF), at: 0)
        remaining >>= 8
      }
      encoded.append(0x80 | UInt8(lengthBytes.count))
      encoded.append(contentsOf: lengthBytes)
    }
    encoded.append(contentsOf: content)
    return encoded
  }
}

//
//  TesseraTests.swift
//  TesseraTests
//

import XCTest
@testable import Tessera

final class TesseraTests: XCTestCase {

    // MARK: - License Key Parsing

    func testValidKeyParsing() throws {
        // A syntactically valid key (signature won't verify without matching keypair)
        let payload = #"{"lid":"test-123","iat":1712300000,"exp":0,"tier":"pro","feat":0,"v":1}"#
        let payloadB64 = Data(payload.utf8).base64URLEncodedString()
        let fakeSignature = Data(repeating: 0, count: 64).base64URLEncodedString()

        let rawKey = "TESS-\(payloadB64).\(fakeSignature)"
        let parsed = try TesseraLicenseKey(rawKey: rawKey)

        XCTAssertEqual(parsed.payloadData, Data(payload.utf8))
        XCTAssertEqual(parsed.signatureData.count, 64)
    }

    func testInvalidKeyPrefix() {
        XCTAssertThrowsError(try TesseraLicenseKey(rawKey: "INVALID-abcdef.ghijkl")) { error in
            XCTAssertEqual(error as? TesseraError, .invalidKeyFormat)
        }
    }

    func testMissingSeparator() {
        let payload = Data("test".utf8).base64URLEncodedString()
        XCTAssertThrowsError(try TesseraLicenseKey(rawKey: "TESS-\(payload)")) { error in
            XCTAssertEqual(error as? TesseraError, .invalidKeyFormat)
        }
    }

    // MARK: - License Model

    func testPerpetualLicense() {
        let license = TesseraLicense(
            lid: "test", iat: 1712300000, exp: 0, tier: "pro", feat: 0, v: 1
        )
        XCTAssertTrue(license.isPerpetual)
        XCTAssertFalse(license.isExpired)
        XCTAssertNil(license.expirationDate)
    }

    func testExpiredLicense() {
        let license = TesseraLicense(
            lid: "test", iat: 1712300000, exp: 1712300001, tier: "pro", feat: 0, v: 1
        )
        XCTAssertFalse(license.isPerpetual)
        XCTAssertTrue(license.isExpired)
        XCTAssertNotNil(license.expirationDate)
    }

    func testFutureLicense() {
        let futureExp = Date().timeIntervalSince1970 + 86400 * 365
        let license = TesseraLicense(
            lid: "test", iat: 1712300000, exp: futureExp, tier: "pro", feat: 0, v: 1
        )
        XCTAssertFalse(license.isExpired)
    }

    func testFeatureFlags() {
        let license = TesseraLicense(
            lid: "test", iat: 1712300000, exp: 0, tier: "pro", feat: 0b1010, v: 1
        )
        XCTAssertTrue(license.hasFeature(0b0010))
        XCTAssertTrue(license.hasFeature(0b1000))
        XCTAssertFalse(license.hasFeature(0b0001))
        XCTAssertFalse(license.hasFeature(0b0100))
    }

    // MARK: - Base64URL

    func testBase64URLRoundtrip() {
        let original = Data("Hello, Tessera! 🔑".utf8)
        let encoded = original.base64URLEncodedString()

        XCTAssertFalse(encoded.contains("+"))
        XCTAssertFalse(encoded.contains("/"))
        XCTAssertFalse(encoded.contains("="))

        let decoded = Data(base64URLEncoded: encoded)
        XCTAssertEqual(decoded, original)
    }

    // MARK: - License State

    func testStateIsUnlocked() {
        let license = TesseraLicense(
            lid: "test", iat: 1712300000, exp: 0, tier: "pro", feat: 0, v: 1
        )

        XCTAssertTrue(TesseraState.licensed(license).isUnlocked)
        XCTAssertTrue(TesseraState.trial(daysRemaining: 7).isUnlocked)
        XCTAssertFalse(TesseraState.trialExpired.isUnlocked)
        XCTAssertFalse(TesseraState.expired(license).isUnlocked)
        XCTAssertFalse(TesseraState.revoked(license, message: nil).isUnlocked)
        XCTAssertFalse(TesseraState.unlicensed.isUnlocked)
    }

    // MARK: - Activation request v2

    func testRequestHMACv2BindsLicenseID() {
        let a = ActivationManager.requestHMACv2(kind: "activate", secret: "s", licenseID: "AAAA", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: nil)
        let b = ActivationManager.requestHMACv2(kind: "activate", secret: "s", licenseID: "BBBB", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: nil)
        XCTAssertNotEqual(a, b)
        XCTAssertEqual(a, ActivationManager.requestHMACv2(kind: "activate", secret: "s", licenseID: "aaaa", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: nil))
    }

    func testRequestHMACv2BindsLicenseKeyAndSecret() {
        let base = ActivationManager.requestHMACv2(kind: "activate", secret: "s", licenseID: "l", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: "TESS-a.b")
        XCTAssertNotEqual(base, ActivationManager.requestHMACv2(kind: "activate", secret: "s", licenseID: "l", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: "TESS-a.c"))
        XCTAssertNotEqual(base, ActivationManager.requestHMACv2(kind: "activate", secret: "t", licenseID: "l", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: "TESS-a.b"))
        XCTAssertNotEqual(base, ActivationManager.requestHMACv2(kind: "activate", secret: "s", licenseID: "l", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: nil))
    }

    func testRequestHMACv2BindsAction() {
        let a = ActivationManager.requestHMACv2(kind: "check", secret: "s", licenseID: "l", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: nil)
        let d = ActivationManager.requestHMACv2(kind: "deactivate", secret: "s", licenseID: "l", fingerprint: "f", appID: "app", timestamp: "1", licenseKey: nil)
        XCTAssertNotEqual(a, d)
    }

    func testRequestHMACv2MatchesWorkerVector() {
        // Same vector is asserted by Tools/test/activation.test.mjs (cross-implementation check).
        let mac = ActivationManager.requestHMACv2(kind: "activate", secret: "test-secret", licenseID: "11111111-2222-3333-4444-555555555555", fingerprint: String(repeating: "a", count: 64), appID: "com.example.app", timestamp: "1700000000", licenseKey: "TESS-x.y")
        XCTAssertEqual(mac, "0Y0lB0VIkIj+2vb1KrvnW4yw3wOfGwGkXja2qGCpG2w=")
    }

    func testRequestBodyEncodesVersionAsNumber() throws {
        let data = try XCTUnwrap(ActivationManager.encodeBody(["v": "2", "license_id": "x"]))
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["v"] as? Int, 2)
        XCTAssertEqual(obj["license_id"] as? String, "x")
    }
}

// Make TesseraError Equatable for test assertions
extension TesseraError: Equatable {
    public static func == (lhs: TesseraError, rhs: TesseraError) -> Bool {
        switch (lhs, rhs) {
        case (.invalidKeyFormat, .invalidKeyFormat),
             (.signatureVerificationFailed, .signatureVerificationFailed),
             (.licenseExpired, .licenseExpired),
             (.trialExpired, .trialExpired),
             (.trialTampered, .trialTampered),
             (.clockTampered, .clockTampered),
             (.invalidPublicKey, .invalidPublicKey),
             (.decodingFailed, .decodingFailed),
             (.integrityCheckFailed, .integrityCheckFailed):
            return true
        case (.licenseRevoked(let a), .licenseRevoked(let b)):
            return a == b
        case (.keychainError(let a), .keychainError(let b)):
            return a == b
        default:
            return false
        }
    }
}

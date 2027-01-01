//
//  VerificationTests.swift
//  TesseraTests
//

import CryptoKit
import StoreKit
import XCTest
@testable import Tessera

final class VerificationTests: XCTestCase {
    private let message = "check:fresh:fp:nonce:"
    private let secret = "shared"

    private var hmac: String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: SymmetricKey(data: Data(secret.utf8)))
        return Data(mac).base64EncodedString()
    }

    private func isAuthentic(signature: String?, key: Curve25519.Signing.PublicKey?) -> Bool {
        ResponseAuthentication.isAuthentic(message: message, ed25519Signature: signature, hmac: hmac, publicKey: key, secret: secret)
    }

    func testConfiguredKeyRequiresSignature() throws {
        let key = Curve25519.Signing.PrivateKey()
        let good = try key.signature(for: Data(message.utf8)).base64EncodedString()
        XCTAssertTrue(isAuthentic(signature: good, key: key.publicKey))
        // A valid HMAC alone is not enough once a key is configured.
        XCTAssertFalse(isAuthentic(signature: nil, key: key.publicKey))
        XCTAssertFalse(isAuthentic(signature: "not base64!", key: key.publicKey))
        XCTAssertFalse(isAuthentic(signature: good, key: Curve25519.Signing.PrivateKey().publicKey))
    }

    func testHMACIsUsedWithoutAKey() {
        XCTAssertTrue(isAuthentic(signature: nil, key: nil))
    }

    func testOnlyVerifiedStoreKitResultsAreUsed() {
        XCTAssertEqual(TesseraBuildInfo.verifiedValue(VerificationResult<String>.verified("x")), "x")
        XCTAssertNil(TesseraBuildInfo.verifiedValue(VerificationResult<String>.unverified("x", .invalidSignature)))
    }
}

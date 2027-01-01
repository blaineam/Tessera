//
//  ResponseAuthentication.swift
//  Tessera
//
//  Authentication of trial and activation server responses.
//

import Foundation
import CryptoKit

enum ResponseAuthentication {
    /// With a verification key configured, only a valid Ed25519 signature is
    /// accepted. The shared-secret HMAC is used only when no key is configured.
    static func isAuthentic(
        message: String,
        ed25519Signature: String?,
        hmac: String,
        publicKey: Curve25519.Signing.PublicKey?,
        secret: String?
    ) -> Bool {
        let data = Data(message.utf8)

        if let publicKey {
            guard let ed25519Signature, let signature = Data(base64Encoded: ed25519Signature) else {
                return false
            }
            return publicKey.isValidSignature(signature, for: data)
        }

        guard let secret, let mac = Data(base64Encoded: hmac) else { return false }
        return HMAC<SHA256>.isValidAuthenticationCode(mac, authenticating: data, using: SymmetricKey(data: Data(secret.utf8)))
    }
}

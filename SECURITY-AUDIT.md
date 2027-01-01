# Security Audit

- **Last audit:** 2026-12-09 (AI-assisted, Claude, iterative loop)
- **Audited commit:** d5a24aee2871758ac0911369892b65e75807607e
- **Result:** fixed and deployed 2026-12-12; the worker no longer accepts v1 activation at all (deployed 2026-12-31)
- **Method:** see AUDIT-PROMPT.md template (checklist + fix-until-clean loop)

Secrets history (gitleaks, 79 commits): 7 hits, all false positives (a placeholder license key in INTEGRATION_GUIDE.md, and the Stripe curl form in earlier workflow revisions that used the secret variable, no literal key). Tools/pii_public.pem is the public half of the PII-encryption key. CI: license workflows take inputs only through env vars with validation, PII arrives RSA-OAEP encrypted and is masked, private key written 0600, per-app secrets named explicitly, third-party action pinned to SHA. Re-verified the April fixes in SECURITY_AUDIT.md still hold.

## Findings fixed
| # | Severity | Area | Summary | Fix commit |
|---|----------|------|---------|------------|
| - | - | - | None found | - |

## Accepted risks (do not re-raise)
- The trial/activation HMAC secret is compiled into client apps and so is extractable; the April audit added Ed25519-signed responses so the client does not trust the secret for responses. Request authentication remains shared-secret by design.
- KV-based rate limiting and the trial register read-after-write are best effort (Workers KV is eventually consistent).

## Fixed 2027-01-01 (monthly audit)
- Revocation list signatures are mandatory in the library (verified with the license public key), but the dashboard and `revoke` without `--private-key` wrote unsigned lists, which apps ignore. Both now sign or refuse, and CI verifies every `revoked.json` against the app's `public_key.txt`. **The published Ari list stays unsigned, and that CI job red, until "Tessera: Sign Revocation List" is run and Pages is redeployed.**
- Checkout webhook: requires `payment_status` `paid` and an allowed `metadata.tier`, handles `async_payment_succeeded`, issues once per session (KV, best effort). Needs a worker deploy.
- With `responseVerificationKeyBase64` set, trial and activation responses without a valid Ed25519 signature are refused (no HMAC fallback).
- `TesseraBuildInfo` takes the distribution environment only from a verified `AppTransaction`.
- License workflows: actions pinned to commit SHAs, pip requirements pinned with hashes.

## Fixed 2026-12-10 (was "owner action pending")
- Activation v2: request HMAC now covers license_id (and a SHA-256 of the license key); `/activation/activate` additionally requires the issuer-signed TESS key, verified server-side with Ed25519 against `LICENSE_PUBLIC_KEYS`, `lid` must match, unexpired. Missing key/config fails closed. Legacy v1 activate returns 426; v1 check/deactivate still accepted. Client sends v2 (`ActivationManager.requestHMACv2`). Tests: `Tools/test/activation.test.mjs` (13), Swift `testRequestHMACv2*` incl. cross-implementation vector.
- Review-round fixes: license_id lowercased once so case variants share one seat pool (records are keyed by the lowercase UUID the issuer generates); timestamps must be digits only; the action (activate/check/deactivate) is inside the v2 MAC so a captured MAC cannot be replayed on another endpoint. Revocation is deliberately client-side (activation proof checks signature, lid, expiry only).
- Deployed 2026-12-12 (worker version 388b89e4): `LICENSE_PUBLIC_KEYS` set for `com.blainemiller.ari`, `ALLOW_LEGACY_ACTIVATE="true"` while the shipped Ari build still sends v1. Ari pins a Tessera version that sends v2 (`6ed8b15`), and has device activation off (`maxDevicesPerLicense` 0), so it makes no activation call. The worker stopped reading `ALLOW_LEGACY_ACTIVATE`. That worker is deployed since 2026-12-31 (b0ed01b5); the leftover setting does nothing and can be deleted. Ari's `trialRegistryURL` is `tessera.wemiller.workers.dev`, where the worker answers.
- Deploy (needs the Cloudflare login): `LICENSE_PUBLIC_KEYS` must be set first. TRIAL_SECRET was not touched.

## History
| Date | Commit | Passes | Result |
|------|--------|--------|--------|
| 2026-12-09 | d5a24ae | 1 | owner action pending |
| 2026-12-10 | - | 1 | activation v2 implemented; worker deploy pending |

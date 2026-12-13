# Security Audit

- **Last audit:** 2026-12-09 (AI-assisted, Claude, iterative loop)
- **Audited commit:** d5a24aee2871758ac0911369892b65e75807607e
- **Result:** fixed and deployed 2026-12-12; legacy activation still allowed until Ari ships v2
- **Method:** see AUDIT-PROMPT.md template (checklist + fix-until-clean loop)

Secrets history (gitleaks, 79 commits): 7 hits, all false positives (a placeholder license key in INTEGRATION_GUIDE.md, and the Stripe curl form in earlier workflow revisions that used the secret variable, no literal key). Tools/pii_public.pem is the public half of the PII-encryption key. CI: license workflows take inputs only through env vars with validation, PII arrives RSA-OAEP encrypted and is masked, private key written 0600, per-app secrets named explicitly, third-party action pinned to SHA. Re-verified the April fixes in SECURITY_AUDIT.md still hold.

## Findings fixed
| # | Severity | Area | Summary | Fix commit |
|---|----------|------|---------|------------|
| - | - | - | None found | - |

## Accepted risks (do not re-raise)
- The trial/activation HMAC secret is compiled into client apps and so is extractable; the April audit added Ed25519-signed responses so the client does not trust the secret for responses. Request authentication remains shared-secret by design.
- KV-based rate limiting and the trial register read-after-write are best effort (Workers KV is eventually consistent).
- Revocation list signature verification is optional in the library (when no verifier is configured the https URL is trusted); app Transport Security enforces https for host apps.

## Fixed 2026-12-10 (was "owner action pending")
- Activation v2: request HMAC now covers license_id (and a SHA-256 of the license key); `/activation/activate` additionally requires the issuer-signed TESS key, verified server-side with Ed25519 against `LICENSE_PUBLIC_KEYS`, `lid` must match, unexpired. Missing key/config fails closed. Legacy v1 activate returns 426 unless `ALLOW_LEGACY_ACTIVATE=true`; v1 check/deactivate still accepted. Client sends v2 (`ActivationManager.requestHMACv2`). Tests: `Tools/test/activation.test.mjs` (13), Swift `testRequestHMACv2*` incl. cross-implementation vector.
- Review-round fixes: license_id lowercased once so case variants share one seat pool (records are keyed by the lowercase UUID the issuer generates); timestamps must be digits only; the action (activate/check/deactivate) is inside the v2 MAC so a captured MAC cannot be replayed on another endpoint. Revocation is deliberately client-side (activation proof checks signature, lid, expiry only).
- Deployed 2026-12-12 (worker version 388b89e4): `LICENSE_PUBLIC_KEYS` set for `com.blainemiller.ari`, `ALLOW_LEGACY_ACTIVATE="true"` while the shipped Ari build still sends v1. **Remaining owner step:** ship an Ari build on this Tessera version, then remove `ALLOW_LEGACY_ACTIVATE` and redeploy. Note Ari's `trialRegistryURL` is `tessera.blaineams3.workers.dev`, which does not resolve; the worker answers at `tessera.wemiller.workers.dev`.
- Deploy order (needs the Cloudflare login): set `LICENSE_PUBLIC_KEYS`, deploy worker with `ALLOW_LEGACY_ACTIVATE="true"`, ship app updates, then unset it. TRIAL_SECRET was not touched.
- Optional: configure a revocation signature verifier in every host app so the list does not depend on TLS alone.

## History
| Date | Commit | Passes | Result |
|------|--------|--------|--------|
| 2026-12-09 | d5a24ae | 1 | owner action pending |
| 2026-12-10 | - | 1 | activation v2 implemented; worker deploy pending |

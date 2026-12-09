# Security Audit

- **Last audit:** 2026-12-09 (AI-assisted, Claude, iterative loop)
- **Audited commit:** d5a24aee2871758ac0911369892b65e75807607e
- **Result:** owner action pending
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

## Owner action required
- Medium: the worker's activation endpoints authenticate with an HMAC over fingerprint:app_id:timestamp only, so license_id is not covered. Anyone holding the client secret can call /activation/activate with a real license UUID (the UUIDs are public in Site/apps/*/licensing/licenses.json) and fill its device seats with made-up fingerprints. Fix: include license_id in the HMAC (new request version, deploy the worker accepting both, then ship the client). Not changed here because it breaks deployed clients and needs a coordinated rollout.
- Optional: configure a revocation signature verifier in every host app so the list does not depend on TLS alone.

## History
| Date | Commit | Passes | Result |
|------|--------|--------|--------|
| 2026-12-09 | d5a24ae | 1 | owner action pending |

# Security Policy

Thank you for taking the time to look after Tessera. If you think you have found a
security problem, I want to hear about it, and I will take it seriously.

## How to report

Please report privately, not in a public issue, discussion, or pull request.

1. Open this repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Tell me what you found, how to reproduce it, and what you think the impact is.

That opens a private conversation between you and me on GitHub. Nobody else can
see it until we decide to publish a fix and an advisory together.

## What is in scope

Tessera is an app licensing system: an Ed25519-signed license format, a Swift library, a Cloudflare Worker for Stripe, command-line tools, GitHub Actions that generate licenses, and a static site and dashboard. The sensitive parts are:

- anything that forges, extends or bypasses a license, trial, revocation or device seat limit
- the signing private key: any path where it could be exposed, logged or misused
- the GitHub Actions workflows that sign licenses (input handling, script injection, secrets)
- the Worker: webhook verification, request authentication, and handling of customer details (including the encrypted personal-data fields)
- the static site and dashboard, including anything that could leak data or run attacker script

Tessera is meant to be forked, so please say whether a problem is in the shipped code or in how a particular setup uses it.

If you are not sure whether something counts, report it anyway. I would rather
read one report too many than miss one.

## What to expect

- An acknowledgement within a few days.
- A straight answer on whether I can reproduce it and how serious I think it is.
- A fix or a clear plan, and a heads-up before anything is published.
- Credit in the release notes and advisory if you would like it. Just say how you
  want to be named, or that you would rather stay anonymous.

Please give me a reasonable chance to ship a fix before you share details
publicly.

## Supported versions

Security fixes go into the **latest release**. If you are on an older one, the
fix is to update.

Earlier findings and how they were fixed are written up in [SECURITY_AUDIT.md](SECURITY_AUDIT.md). That file is an audit report, not a policy; this page is the policy.

Thank you for helping keep this project and the people who use it safe.

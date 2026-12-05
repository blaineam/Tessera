# Contributing to Tessera

Thanks for being here. Tessera is a self-hosted licensing platform for Mac and iOS apps: Ed25519-signed license keys, trials, revocation, device seats, a Stripe-backed Cloudflare Worker, and a static dashboard and site.

Small fixes, bug reports, and good questions are all welcome. You do not need to
ask permission to fix a typo or a clear bug.

## Before you start

- For anything bigger than a small fix (a new feature, a behavior change, a big
  refactor), please **open an issue first** so we can agree on the shape before
  you spend your time.
- Look through existing issues and pull requests in case someone is already on it.
- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- Found a security problem? Please do not open a public issue. Follow
  [SECURITY.md](SECURITY.md) instead.

## Building and testing

The Swift library:

```bash
swift build
swift test
```

The tools in `Tools/` are Python and JavaScript. For the command-line tool:

```bash
pip install -r Tools/requirements.txt
python3 Tools/tessera_cli.py --help
```

The payment Worker is `Tools/stripe_worker.js`, configured by `Tools/wrangler.toml`. The `Site/` folder is plain static HTML. If you change the Worker or the license format, say in the pull request how you tested it; never use real keys or customer data, and never commit a private key.

## Code style

Swift code follows the surrounding style and avoids third-party dependencies. Keep Python and JavaScript plain and readable. Anything touching signing, verification or keys deserves a test in `Tests/TesseraTests` and extra care. Past security work is written up in [SECURITY_AUDIT.md](SECURITY_AUDIT.md).

## Sending a pull request

1. Fork the repository and make a branch from `main`.
2. Keep the change focused. One idea per pull request is much easier to review.
3. Run the checks above and say in the description what you ran.
4. Describe what changed and why, and link the issue if there is one.

I read every pull request. I may ask for changes, and I may sometimes say no to
something that is good but does not fit; I will always tell you why.

## License of your contributions

Tessera is released under the terms in [LICENSE](LICENSE). By opening a pull request you
agree that your contribution is licensed under those same terms. There is no CLA
and no sign-off requirement.

## Reporting bugs

Open an issue and include:

- what you expected, and what happened instead
- the smallest steps that reproduce it
- version or commit, and your OS
- whether it is in the Swift library, the CLI, the Worker, a workflow, or the site
- never include a private key, license secret or customer detail

Thank you for helping make Tessera better.

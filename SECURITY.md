# Security policy

## Report a vulnerability

Please report it privately: open the repository's **Security** tab and choose **Report a vulnerability**. Don't open a public issue or pull request for it.

Include the commit you tested, the steps to reproduce it and what an attacker could do. Never include real credentials or private code.

## What matters most

- A way to get a green `limpid/gate` check without fresh evidence for the exact commit.
- A way for a pull request's content (diff, title, commit trailers, model output) to gain authority over the gate.
- Reading or writing another installation's ledger.
- Forged webhooks, or access to the internal jobs route without its secret.
- Exceeding the daily model-review budget.

## Supported versions

Only the latest commit on `main` is supported.

# Security policy

## Reporting a vulnerability

Do not open a public issue, pull request, or discussion for a security
problem.

Use GitHub's private reporting: **Security → Advisories → Report a
vulnerability** on this repository
(`https://github.com/Orinex-Soroban/orinex-relay/security/advisories/new`).
Maintainers are notified privately and can coordinate a fix and disclosure
timeline with you. You can also contact the maintainer listed in `README.md`
directly for urgent cases.

Include, as far as you can:

- The affected file, function, or commit hash.
- The impact: cursor corruption, missed or duplicated events, secret leakage,
  denial of service, or wrong indexed state.
- Reproduction steps, ideally a failing test or a minimal config and event
  payload.
- Whether the issue is already public anywhere.

We aim to acknowledge a report within 72 hours, confirm or dispute the finding
with reasoning, and ship a fix plus a regression test before public disclosure.

## Scope

In scope:

- `src/**` — configuration validation, RPC polling, cursor handling, event
  decoding, state application, idempotency, and state-file persistence.
- `tests/**` — test helpers that could hide real failures.
- `scripts/**` — release and issue scripts that could leak credentials or
  publish wrong release metadata.
- `.github/workflows/**` — workflow permissions and secret handling.
- The documented deployment topology and environment variable handling.

Out of scope:

- Vulnerabilities in `orinex-core` contracts or `@orinex-soroban/client`
  bindings. Report those to their own repositories.
- Soroban RPC provider outages, Stellar network availability, and protocol
  issues outside this code.
- Findings that require access to a host, state file, or secret the operator
  already controls.
- Dependency vulnerabilities that are already fixed in a newer release; report
  the version issue, not an exploit chain.

## Secret and RPC credential handling

- Never commit `.env`, RPC provider API keys, funded secret keys, or private
  endpoints. `.gitignore` excludes `.env`; use `.env.example` for variable
  names only.
- `SOROBAN_RPC_URL` is the only RPC endpoint. Do not add a fallback to Horizon
  or any non-Soroban event stream. Ingestion uses Soroban RPC `getEvents` with
  ledger cursors only.
- Logs are structured JSON and must not include secret values or full RPC URLs
  that contain API keys. Treat `txHash`, `ledger`, `contractId`, and `eventId`
  as public data.
- The relay does not sign transactions and must not hold a Stellar secret key.
  If a deployment mounts credentials for RPC access, inject them at runtime
  through the host secret store, not through the repository.
- Keep `DATABASE_URL` private. The state file holds the cursor and indexed
  state; expose it only to the relay process and backups.
- Rotate any RPC credential that appears in a log, issue, or commit, then
  remove it from the repository history before disclosure.

## What we consider a real finding

- A way for an attacker to make the relay advance its cursor past unapplied
  events, or skip events permanently.
- A way to apply the same event twice with different state, or to bypass the
  event-id idempotency check.
- A way to corrupt the state file, break atomic cursor commits, or load a
  forged state file without validation.
- A way to inject an event from an unexpected contract or an unvalidated
  payload that changes indexed state.
- Leakage of secrets, RPC credentials, or private database paths through logs,
  errors, release notes, or scripts.
- A workflow or script change that runs untrusted code with write tokens or
  publishes a release from untrusted input.

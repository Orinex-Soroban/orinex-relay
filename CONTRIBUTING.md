# Contributing to orinex-relay

Thanks for picking up an issue. This repository is the off-chain Soroban event
indexer for Orinex. A change is ready when CI passes and the behavior is
documented and tested.

## Before you start

- Read `README.md` for the indexing scope, environment variables, and topology.
- Comment on the issue you intend to work on so two people do not duplicate
  work.
- Ask in the issue if the requirements are ambiguous. Scope changes mid-PR are
  the main cause of rejected work.

## Local setup

Requires Node.js 22.12.0 or newer.

```bash
npm install
cp .env.example .env
# Set STELLAR_NETWORK, SOROBAN_RPC_URL, NETWORK_PASSPHRASE,
# CONTRACT_ID, and START_LEDGER in .env.
npm run dev
```

`npm install` also builds the pinned `@orinex-soroban/client` package from the
GitHub archive in `package.json`.

## Environment validation

- Read environment variables only in `src/config.ts` through `loadConfig`.
  Other modules receive the validated `Config` object and never read
  `process.env`.
- Add new variables to `Config`, `.env.example`, the README table, and tests
  for both valid and invalid values.
- Required variables fail fast with a message that names the variable. List
  every problem in one pass.
- Validate URLs, network passphrase/network pairs, contract IDs, and integers
  before the service starts. Do not add a default that hides a missing
  required value.
- `DATABASE_URL` is a private local state-file path. Remote database URLs are
  rejected by config validation; do not weaken that check or add a public
  default.

## Soroban-only ingestion

- The relay reads contract events only through Soroban RPC `getEvents` with
  ledger cursors (`startLedger` on first run, then the saved `cursor`).
- Do not add a Horizon event-stream fallback, REST polling fallback, or any
  non-Soroban ingestion path. Such a change will be rejected.
- Events are decoded with the typed types and helpers from
  `@orinex-soroban/client` where available. Do not hand-copy contract IDs,
  error codes, or event schemas that the client already exports.
- Keep the cursor advance in the same state transaction as the applied events.
  A crash must never leave a cursor ahead of the indexed state.

## Structured logging

- Use the `Logger` from `src/logger.ts`. Do not use `console.log` or write raw
  JSON by hand outside the logger and the startup error path.
- Include `ledger`, `txHash`, `contractId`, `eventId`, and `eventType` wherever
  those values exist. Pass errors as the `error` field, not by string
  concatenation.
- Rejections must be visible: log unknown, malformed, or invalid-transition
  events at `error` level and record them in `rejectedEvents`.
- Never log secrets, RPC API keys, or full credential-bearing URLs.
- Add or update logger assertions when you add a new log record.

## Idempotency tests

Every change to decoding, state application, storage, or polling must keep the
idempotency guarantees covered:

- Re-applying the same event id is a no-op and leaves state unchanged.
- Rejected events are not re-applied or re-logged on replay.
- Replaying a page after a simulated crash before commit produces duplicates
  only, and the cursor does not advance past unapplied events.
- Cursor and state commit atomically; a failed transaction leaves both the
  in-memory state and the on-disk state unchanged.
- Retry/backoff tests verify bounded delays and that exhausted retries leave
  the cursor unchanged.

Run the tests locally with:

```bash
npm run typecheck
npm test
npm run build
```

These match the CI job `Typecheck, test, build` in
`.github/workflows/ci.yml`. Do not skip a test, weaken an assertion, or add
`skip`/`only` to hide a failure.

## Commit conventions

Use conventional commits, one logical unit per commit:

```
feat(poller): resume from the stored cursor after restart
fix(handlers): reject duplicate deal.created events
test(store): cover atomic cursor rollback on write failure
docs(readme): document stateful hosting topology
chore(scripts): add release script for v0.1.0
```

- Stage specific files. Do not use `git add .` or `git add -A`.
- Keep code, tests, and docs in separate commits when they are separate
  changes.
- Reference the issue in the commit body when one exists (`Refs #12`).

## Pull requests

- Branch from `main` and open a PR. `main` requires a PR with the CI check
  `Typecheck, test, build` passing.
- PR description: what changed, why, and how you verified it. Paste relevant
  test output when fixing a bug.
- Keep PRs small enough to review in one sitting.
- Do not commit `.env`, `data/`, `dist/`, `node_modules/`, or generated state
  files.
- Do not change release scripts or metadata scripts in an unrelated PR.

## What not to submit

- A Horizon-only or Horizon-fallback event stream, in code, docs, or scripts.
- A cursor update that is not atomic with the state update.
- Unvalidated event fields, unchecked address formats, or unchecked integer
  ranges.
- Secrets, RPC credentials, or private endpoints in code, docs, scripts, or
  tests.
- `TODO`/`FIXME` stubs, stub modules, commented-out logic, or disabled tests.
- Changes to event topics or payload shapes without a matching `orinex-core`
  change and updated tests.

## Security

Do not open a public issue for a vulnerability. See `SECURITY.md`.

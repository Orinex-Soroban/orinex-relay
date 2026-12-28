#!/usr/bin/env bash
# Create the Wave backlog issues for orinex-relay.
#
# Safe to re-run: issues with an existing title are skipped.
# Requires: gh CLI authenticated with repo access (repo scope).
# Usage: ./scripts/create-issues.sh
#        REPO=owner/name ./scripts/create-issues.sh

set -euo pipefail

REPO="${REPO:-Orinex-Soroban/orinex-relay}"

if ! command -v gh >/dev/null 2>&1; then
  echo "error: gh CLI is required" >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "error: gh is not authenticated; run 'gh auth login'" >&2
  exit 1
fi

echo "Target repository: ${REPO}"

ensure_label() {
  local name="$1"
  local color="$2"
  local description="$3"
  gh label create "${name}" \
    --repo "${REPO}" \
    --color "${color}" \
    --description "${description}" \
    --force >/dev/null
}

create_issue() {
  local title="$1"
  local labels="$2"
  local body="$3"

  if gh issue list \
    --repo "${REPO}" \
    --state all \
    --limit 200 \
    --json title \
    --jq '.[].title' | grep -Fxq "${title}"; then
    echo "skip (exists): ${title}"
    return 0
  fi

  gh issue create \
    --repo "${REPO}" \
    --title "${title}" \
    --label "${labels}" \
    --body "${body}" >/dev/null
  echo "created: ${title}"
}

ensure_label "reliability" "d93f0b" "Cursor, retry, and recovery behavior"
ensure_label "storage" "1d76db" "State store, lock, and schema changes"
ensure_label "testing" "0e8a16" "Test coverage and idempotency checks"
ensure_label "security" "b60205" "Secret handling and credential safety"
ensure_label "observability" "5319e7" "Health, metrics, and operational visibility"
ensure_label "performance" "fbca04" "Resource usage and long-running state growth"
ensure_label "ci" "bfd4f2" "GitHub Actions and repository automation"

create_issue \
  "Recover the RPC cursor after gaps, retention loss, and invalid cursors" \
  "reliability,enhancement" \
  "$(cat <<'EOF'
## Problem

The relay persists one Soroban RPC cursor in the local state file. If RPC
rejects that cursor or it falls outside the retention window, the poller keeps
retrying the same request and never makes progress. Operators need a clear,
safe recovery path.

## Scope

- Detect RPC responses that mean the cursor is invalid or too old.
- Add a recovery path that resumes from `START_LEDGER` or an explicitly
  configured ledger, without silently skipping events.
- Keep cursor and state commits atomic during recovery.
- Document the recovery steps in README and CONTRIBUTING.
- Keep Soroban RPC `getEvents` as the only ingestion path. Do not add a Horizon
  or REST fallback.

## Acceptance criteria

- [ ] Invalid or expired cursor produces a clear error log with `contractId` and cursor context.
- [ ] Recovery path is documented and covered by a test.
- [ ] Recovery never advances the cursor past unapplied events.
- [ ] Replayed events after recovery stay idempotent by event id.
- [ ] `npm run typecheck`, `npm test`, and `npm run build` pass.
EOF
)"

create_issue \
  "Harden bounded backoff and retry for Soroban RPC getEvents" \
  "reliability,enhancement" \
  "$(cat <<'EOF'
## Problem

Transient Soroban RPC failures must not crash the worker or advance the
cursor. The retry loop needs bounded delays, clear logs, and protection
against pathological responses.

## Scope

- Review the existing retry policy in `src/poller.ts` (`maxAttempts`,
  `baseDelayMs`, `maxDelayMs`).
- Add jitter to avoid synchronized retries if multiple workers are deployed.
- Make retry values configurable if operators need different limits.
- Treat malformed or partial `getEvents` responses safely.
- Stop pagination when the cursor does not advance.
- Keep `getEvents` against Soroban RPC as the only ingestion path. Do not add
  a Horizon fallback.

## Acceptance criteria

- [ ] Retry delays stay bounded and are asserted in tests.
- [ ] Exhausted retries keep the cursor unchanged and log full context.
- [ ] Abort signals stop retries promptly.
- [ ] Tests cover repeated failures, recovery, and cursor stability.
- [ ] Logs include `contractId`, attempt, delay, and error cause.
EOF
)"

create_issue \
  "Classify non-retryable Soroban RPC errors and fail fast with guidance" \
  "reliability,bug" \
  "$(cat <<'EOF'
## Problem

`Poller.withRetry` retries every thrown error. Auth failures (401/403), bad
requests (400), and incompatible RPC endpoints will not recover with retries,
so the relay spins and hides the real problem from operators.

## Scope

- Add an error classification helper that separates retryable failures
  (network errors, 429, 5xx) from non-retryable failures (auth, bad request,
  invalid cursor, misconfigured URL).
- Log non-retryable failures at `error` level with a short operator action.
- Stop the poll cycle or exit non-zero for configuration-level failures
  instead of looping forever.
- Coordinate with the cursor recovery issue when an invalid cursor error is
  classified.
- Keep ingestion on Soroban RPC `getEvents` with ledger cursors only. No
  Horizon fallback.

## Acceptance criteria

- [ ] Error classification is unit-tested with representative RPC errors.
- [ ] Non-retryable errors do not consume retry attempts or wait for backoff.
- [ ] Retryable errors keep the existing bounded backoff behavior.
- [ ] Error logs never include RPC credentials or full secret-bearing URLs.
EOF
)"

create_issue \
  "Fail fast when START_LEDGER predates the Soroban RPC retention window" \
  "reliability,bug" \
  "$(cat <<'EOF'
## Problem

On first run, `Poller.pollOnce` only logs a warning when `START_LEDGER` is
older than `page.oldestLedger`. The relay then continues from the retention
edge, so earlier events are missing from indexed state without the operator
explicitly accepting the gap.

## Scope

- Detect `START_LEDGER` older than the RPC retention window before processing
  the page.
- Add an explicit opt-in setting (for example `ALLOW_RETENTION_GAP=true`) for
  operators who accept a partial history.
- Default behavior should fail clearly with the oldest available ledger and the
  configured `START_LEDGER` in the error.
- Document the behavior in README env vars and `.env.example`.
- Do not add a Horizon or archive backfill fallback; Soroban RPC `getEvents`
  remains the only source.

## Acceptance criteria

- [ ] First run fails with a clear error when the gap is not allowed.
- [ ] First run proceeds with a visible warning when explicitly allowed.
- [ ] Config validation and poller tests cover both modes.
- [ ] README and `.env.example` document the variable and default.
EOF
)"

create_issue \
  "Add state schema migrations for versioned relay state" \
  "storage,enhancement" \
  "$(cat <<'EOF'
## Problem

`RelayState` is versioned (`STATE_VERSION = 1`) and unknown versions fail
startup. Future event or record shape changes need a safe migration path that
preserves the cursor and idempotency records.

## Scope

- Add a migration runner that upgrades older state versions in order.
- Run migrations atomically (temp file, fsync, rename), like normal writes.
- Keep `processedEvents` and `rejectedEvents` keyed by Soroban event id.
- Reject unknown future versions or corrupt state with a clear `StoreError`.
- Do not lose the cursor when a migration fails.

## Acceptance criteria

- [ ] Migration functions are pure draft-to-draft transforms and tested.
- [ ] Startup fails safely on corrupt or unsupported state.
- [ ] Tests cover migration success, rollback on failure, and cursor preservation.
- [ ] CONTRIBUTING or README documents the migration process.
EOF
)"

create_issue \
  "Deep-validate relay state records when loading relay-state.json" \
  "storage,bug" \
  "$(cat <<'EOF'
## Problem

`parseState` in `src/store.ts` checks only top-level types. A truncated or
hand-edited state file can contain invalid deal records, non-numeric
`lastLedger` values inside `processedEvents`, or malformed settlement data.
The relay would load that state and fail later during event application.

## Scope

- Validate `config`, `deals`, `processedEvents`, and `rejectedEvents` record
  fields on load: string ids, integer ledgers, ISO timestamps, allowed status
  names, and known settlement kinds.
- Keep validation errors as `StoreError` with the state file path.
- Do not silently drop or repair invalid records by default.
- Add focused tests with corrupt nested records and a valid state fixture.
- No behavior change to cursor commits or event idempotency.

## Acceptance criteria

- [ ] Invalid nested records fail startup with a message that names the field.
- [ ] Valid state from the current writer loads unchanged.
- [ ] Tests cover each top-level and nested validation branch.
- [ ] Existing store and poller tests still pass.
EOF
)"

create_issue \
  "Add a single-writer lock for the state file" \
  "storage,reliability" \
  "$(cat <<'EOF'
## Problem

README instructs operators to run one worker per state store, but the code
does not enforce it. Two workers pointed at the same state file can overwrite
each other's cursor and indexed state.

## Scope

- Add an exclusive lock beside the state file (for example
  `${statePath}.lock`) using an atomic create with the process id.
- Fail startup with a clear `StoreError` when another live process holds the
  lock.
- Release the lock on clean shutdown and detect stale locks from dead pids on
  the same host.
- Keep compatibility with the existing atomic state-file replace.
- Document the lock behavior and stale-lock recovery in README.

## Acceptance criteria

- [ ] A second `RelayStore.open` on the same path fails while the first is open.
- [ ] Lock is released after `RelayStore.close()` or process exit.
- [ ] Stale-lock detection is tested.
- [ ] Lock errors include the state path and owning pid without secrets.
EOF
)"

create_issue \
  "Bound processedEvents and rejectedEvents growth with safe compaction" \
  "storage,performance" \
  "$(cat <<'EOF'
## Problem

`RelayState.processedEvents` and `rejectedEvents` keep every event id forever.
A long-running relay grows the JSON state file without bound, which slows
every atomic rewrite and increases disk use.

## Scope

- Add a compaction mechanism that removes old event records behind a safe
  ledger boundary, while preserving recent replay protection.
- Expose retention as a documented optional setting with a sensible default.
- Never compact events at or above the saved cursor or current `lastLedger`.
- Preserve the cursor, `lastLedger`, config, and deals unchanged.
- Add tests proving a replayed page near the cursor is still deduplicated.
- Document the tradeoff: very old replays after compaction could be re-applied
  only if the RPC returns them, which should not happen with a valid cursor.

## Acceptance criteria

- [ ] State size is bounded for long runs with many events.
- [ ] Compaction runs inside the same atomic transaction as state writes.
- [ ] Tests cover retention boundaries, disabled compaction, and cursor safety.
- [ ] Configuration is documented in README and `.env.example`.
EOF
)"

create_issue \
  "Add backup and restore tooling for the relay state file" \
  "storage,enhancement" \
  "$(cat <<'EOF'
## Problem

Losing `relay-state.json` forces a restart from `START_LEDGER`, which may be
outside the Soroban RPC retention window. Operators need a simple, safe backup
and restore flow.

## Scope

- Add a backup script (for example `scripts/backup-state.sh`) that copies the
  state file with a timestamp and checksum, and refuses to overwrite an
  existing backup.
- Add a restore script that verifies JSON shape/version and checksum before
  replacing the live file atomically.
- Make paths configurable with defaults matching `DATABASE_URL` and the state
  file layout.
- Keep scripts free of secrets and safe to run from cron.
- Document backup/restore steps and verify behavior in README.

## Acceptance criteria

- [ ] Backup produces a readable JSON snapshot plus checksum.
- [ ] Restore rejects corrupt JSON or unsupported state versions.
- [ ] Restore does not leave a partial live state file on failure.
- [ ] Scripts pass `bash -n` and are documented in README.
EOF
)"

create_issue \
  "Expand idempotency and Soroban event decoding test coverage" \
  "testing" \
  "$(cat <<'EOF'
## Problem

The relay relies on event id idempotency and strict decoding for correctness.
Coverage should lock in every event type, malformed payload, replay path, and
crash boundary.

## Scope

- Cover all `orinex-core` events: `init`, `cfg.fee`, `cfg.payout`,
  `deal.created`, `deal.funded`, `deal.released`, `deal.refunded`,
  `deal.disputed`, `deal.resolved`.
- Keep decoding aligned with typed values and helpers from
  `@orinex-soroban/client`.
- Test duplicate event ids, previously rejected events, page replay after a
  crash before commit, out-of-order events, and serialized concurrent
  transactions.
- Test malformed ScVal, unknown topics, extra/missing fields, wrong contract
  id, and invalid transitions.
- Confirm events are read only through Soroban RPC `getEvents` with ledger
  cursors; no Horizon fallback fixtures.

## Acceptance criteria

- [ ] A repeated event id produces no state change and no duplicate error log.
- [ ] Replaying a page keeps the cursor stable and counts duplicates.
- [ ] Failed transactions leave memory and disk state unchanged.
- [ ] `npm run typecheck`, `npm test`, and `npm run build` pass.
EOF
)"

create_issue \
  "Add startup config validation tests for loadConfig" \
  "testing,good first issue" \
  "$(cat <<'EOF'
## Problem

`src/config.ts` validates every environment variable and fails fast, but there
are no tests for `loadConfig`. Regressions in required fields, defaults, URL
checks, or network/passphrase matching would go unnoticed.

## Scope

- Add `tests/config.test.ts` covering `loadConfig` and `ConfigError`.
- Cover each required variable missing, malformed URL, mismatched
  `STELLAR_NETWORK`/`NETWORK_PASSPHRASE`, invalid `CONTRACT_ID`, non-positive
  `START_LEDGER`, `POLL_INTERVAL_MS` bounds, invalid `LOG_LEVEL`, and remote
  `DATABASE_URL` rejection.
- Cover defaults for optional variables and successful parsing.
- Assert that all problems are reported in one pass and that paths resolve
  correctly.
- Do not change runtime behavior unless a test exposes a real validation gap.

## Acceptance criteria

- [ ] Tests pass with `npm test`.
- [ ] Every branch of `loadConfig` has at least one assertion.
- [ ] No secrets or real RPC URLs are required by the tests.
- [ ] Error messages name the invalid variable.
EOF
)"

create_issue \
  "Redact secrets, RPC credentials, and URL userinfo in structured logs" \
  "security,testing" \
  "$(cat <<'EOF'
## Problem

SECURITY.md requires logs to exclude secrets and credential-bearing RPC URLs,
but `src/logger.ts` serializes every field as-is. Error objects from the Stellar
SDK or HTTP layer can include request URLs with API keys, auth headers, or
query tokens.

## Scope

- Add redaction in the logger before serialization for sensitive keys
  (`authorization`, `token`, `secret`, `password`, `apiKey`, and similar) and
  for URL userinfo/query values that look like credentials.
- Keep operational fields intact: `ledger`, `txHash`, `contractId`, `eventId`,
  `eventType`, and cursor values.
- Apply redaction to nested objects and `Error.cause` chains.
- Add tests proving secrets do not appear in output and bigint/circular
  handling still works.
- Document redaction behavior in SECURITY.md or CONTRIBUTING.md.

## Acceptance criteria

- [ ] Log lines never contain supplied secret values or URL userinfo.
- [ ] Normal log fields remain available for debugging.
- [ ] Circular references and bigint values still serialize safely.
- [ ] Unit tests cover flat, nested, error, and URL redaction cases.
EOF
)"

create_issue \
  "Add an optional health and readiness endpoint with cursor lag status" \
  "observability,enhancement" \
  "$(cat <<'EOF'
## Problem

The relay runs as a background worker with no way for a host or operator to
check liveness, readiness, cursor position, or lag behind `latestLedger`
without reading logs.

## Scope

- Add an optional local HTTP server controlled by a documented setting (for
  example `HEALTH_PORT`, disabled by default) bound to `127.0.0.1` unless
  explicitly configured.
- Add `/healthz` for process liveness and `/readyz` for store-open readiness,
  returning `cursor`, `lastLedger`, `latestLedger`, lag, last poll time, and
  last error summary.
- Return non-200 when the poller is shutting down or the store failed.
- Close the server cleanly during SIGINT/SIGTERM shutdown.
- Keep responses free of secrets, RPC credentials, and full config dump.
- Add config, `.env.example`, README entries, and tests with an ephemeral port.

## Acceptance criteria

- [ ] Server is off when the setting is absent.
- [ ] `/healthz` and `/readyz` return expected JSON fields and status codes.
- [ ] Shutdown stops the server without leaving the process open.
- [ ] Tests do not depend on a fixed port or external network.
EOF
)"

create_issue \
  "Add a container image and stateful deployment example" \
  "enhancement,documentation" \
  "$(cat <<'EOF'
## Problem

The README documents the stateful topology (worker and state store in the same
region, private `DATABASE_URL`), but the repository has no reproducible way to
build and run the worker in a container with persistent state.

## Scope

- Add a minimal `Dockerfile` based on the supported Node.js runtime, running as
  a non-root user, with the built `dist/` output and production dependencies.
- Add `.dockerignore` excluding `.env`, `data/`, `node_modules/`, tests, and
  git files.
- Add a local compose example that mounts a persistent state volume and sets
  `DATABASE_URL` to the private in-container path. Do not bake secrets into the
  image or example.
- Document same-region placement, private `DATABASE_URL`, single-writer rule,
  and backup expectations.
- Do not add a Horizon fallback or external event stream dependency.

## Acceptance criteria

- [ ] `docker build` succeeds and the image starts the relay with valid env vars.
- [ ] Container runs as a non-root user and writes state only to its volume.
- [ ] No secrets or real RPC credentials are present in the image or compose file.
- [ ] README links to the deployment example and explains the topology.
EOF
)"

create_issue \
  "Add lint and format checks to CI and keep branch protection docs in sync" \
  "ci,testing" \
  "$(cat <<'EOF'
## Problem

CI currently runs typecheck, tests, and build, but it does not enforce a
linter or formatter. Style drift and common TypeScript mistakes can merge
without review noticing.

## Scope

- Add lint and format tooling consistent with the project's Node and strict
  TypeScript setup (for example ESLint plus Prettier, or Biome).
- Add `lint` and `format:check` scripts to `package.json` and fix existing
  issues without weakening TypeScript strictness.
- Run them in `.github/workflows/ci.yml`. Prefer adding steps to the existing
  `verify` job so the required check `Typecheck, test, build` stays unchanged;
  if a new job is added, update `scripts/set-metadata.sh` branch protection
  docs and CONTRIBUTING.
- Document the local commands in CONTRIBUTING.
- Keep the lockfile consistent with `npm ci`.

## Acceptance criteria

- [ ] `npm run lint` and `npm run format:check` pass locally.
- [ ] CI runs the new checks on pushes and pull requests to `main`.
- [ ] Branch protection documentation matches the actual CI check names.
- [ ] Existing typecheck, test, and build steps still pass.
EOF
)"

echo "Done. Created or confirmed 15 issues in ${REPO}."

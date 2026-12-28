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
ensure_label "testing" "0e8a16" "Test coverage and idempotency checks"
ensure_label "storage" "1d76db" "State store and schema changes"

create_issue \
  "Recover the RPC cursor after gaps, retention loss, and corrupt state" \
  "reliability" \
  "$(cat <<'EOF'
## Problem

The relay persists one Soroban RPC cursor in the local state file. If a cursor
is rejected by RPC, falls outside the retention window, or the state file is
corrupt, the relay must fail clearly and offer a safe recovery path.

## Scope

- Detect RPC errors that mean the cursor is invalid or too old.
- Document and implement a recovery procedure that resumes from a known
  ledger with `START_LEDGER` or an operator-supplied ledger.
- Never silently fall back to Horizon, REST, or any non-Soroban event stream.
  Ingestion stays on Soroban RPC `getEvents`.
- Keep cursor and state updates atomic during recovery.
- Replayed events must stay idempotent via the event id.

## Acceptance criteria

- [ ] Invalid/expired cursor produces a clear error log with `contractId` and cursor context.
- [ ] Recovery path is documented in README and covered by a test.
- [ ] Recovery never advances the cursor past unapplied events.
- [ ] Test covers restart and replay after recovery.
EOF
)"

create_issue \
  "Harden bounded backoff and retry for Soroban RPC getEvents" \
  "reliability" \
  "$(cat <<'EOF'
## Problem

Transient Soroban RPC failures must not crash the worker or advance the
cursor. Retries need bounded exponential backoff, clear logs, and protection
against pathological responses.

## Scope

- Review the existing retry policy in `src/poller.ts` (`maxAttempts`,
  `baseDelayMs`, `maxDelayMs`).
- Add jitter or make the retry policy configurable if needed.
- Treat malformed or partial `getEvents` responses safely.
- Stop pagination when the cursor does not advance.
- Keep `getEvents` against Soroban RPC as the only ingestion path. Do not add
  a Horizon fallback.

## Acceptance criteria

- [ ] Retry delays stay bounded and are asserted in tests.
- [ ] Exhausted retries keep the cursor unchanged and log full context.
- [ ] Abort signals stop retries promptly.
- [ ] Tests cover repeated failures, recovery, and cursor stability.
EOF
)"

create_issue \
  "Add state schema migrations for versioned relay state" \
  "storage" \
  "$(cat <<'EOF'
## Problem

`RelayState` is versioned (`STATE_VERSION = 1`) and unknown versions fail
startup. Future event or record shape changes need a safe migration path that
preserves the cursor and idempotency records.

## Scope

- Add a migration runner that upgrades older state versions in order.
- Run migrations atomically (temp file + fsync + rename), like normal writes.
- Keep `processedEvents` and `rejectedEvents` keyed by Soroban event id.
- Reject unknown future versions or corrupt state with a clear `StoreError`.
- Do not lose the cursor when a migration fails.

## Acceptance criteria

- [ ] Migration functions are pure draft-to-draft transforms and tested.
- [ ] Startup fails safely on corrupt or unsupported state.
- [ ] Tests cover migration success, rollback on failure, and cursor preservation.
- [ ] README or CONTRIBUTING documents the migration process.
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
  crash before commit, and concurrent state transactions.
- Test malformed ScVal, unknown topics, extra/missing fields, wrong contract
  id, and invalid transitions.
- Confirm events are read only through Soroban RPC `getEvents` with ledger
  cursors; no Horizon fallback tests or fixtures.

## Acceptance criteria

- [ ] A repeated event id produces no state change and no duplicate error log.
- [ ] Replaying a page keeps the cursor stable and counts duplicates.
- [ ] Failed transactions leave memory and disk state unchanged.
- [ ] `npm run typecheck`, `npm test`, and `npm run build` pass.
EOF
)"

echo "Done. Created or confirmed 4 issues in ${REPO}."

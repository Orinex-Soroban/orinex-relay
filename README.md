<!-- Banner / logo slot: replace this block with the Orinex relay banner when available. -->
<!-- Example: <p align="center"><img src="docs/assets/banner.png" alt="Orinex relay banner" width="100%" /></p> -->
<p align="center">
  <strong>orinex-relay</strong><br />
  <sub>Deterministic Soroban RPC event indexer and worker for the Orinex escrow contract</sub>
</p>

# orinex-relay

[![CI](https://github.com/Orinex-Soroban/orinex-relay/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Orinex-Soroban/orinex-relay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen.svg)](package.json)
[![TypeScript strict](https://img.shields.io/badge/typescript-strict-3178c6.svg)](tsconfig.json)
[![Soroban RPC](https://img.shields.io/badge/ingestion-Soroban%20getEvents-7B2BF9)](src/poller.ts)
[![Network](https://img.shields.io/badge/testnet-deployed-1EB4D4)](https://github.com/Orinex-Soroban/orinex-core/blob/main/deployments/testnet.json)

`orinex-relay` polls Soroban RPC ledger events for the deployed `orinex-core`
`primary` escrow contract, decodes each event with typed values from
`@orinex-soroban/client`, and persists indexed state with a crash-safe cursor.

## Soroban event-indexing scope

- **Soroban RPC only.** Ingestion uses `getEvents` from
  `@stellar/stellar-sdk` against a Soroban RPC endpoint, paging with ledger
  cursors. The first run uses `START_LEDGER`; every later run resumes from the
  saved RPC `cursor`.
- **No Horizon fallback.** This repository does not use Horizon event streams
  or REST endpoints. Do not add a Horizon-only or Horizon-fallback path in
  code, docs, or scripts.
- **Idempotent decoding.** Every Soroban event id is an idempotency key.
  Re-applying an event id is a no-op. Unknown topics, malformed payloads, and
  invalid state transitions are logged at `error` level and stored in
  `rejectedEvents`.
- **Atomic cursor commits.** Applied events and the cursor advance commit in
  one atomic state-file replace. A crash never leaves the cursor ahead of the
  indexed state.
- **Indexed events.** `init`, `cfg.fee`, `cfg.payout`, `deal.created`,
  `deal.funded`, `deal.released`, `deal.refunded`, `deal.disputed`, and
  `deal.resolved`, matching `orinex-core` contract events.
- **Bounded retry.** Transient RPC errors use bounded exponential backoff. When
  retries are exhausted, the cursor stays unchanged and the next poll cycle
  tries again.

## Environment variables

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `STELLAR_NETWORK` | Yes | — | `testnet` or `mainnet`. Must match `NETWORK_PASSPHRASE`. |
| `SOROBAN_RPC_URL` | Yes | — | Soroban RPC endpoint URL (`http://` or `https://`). |
| `NETWORK_PASSPHRASE` | Yes | — | Stellar network passphrase for `STELLAR_NETWORK`. |
| `CONTRACT_ID` | Yes | — | Deployed `orinex-core` contract ID (`C...`). |
| `START_LEDGER` | Yes | — | First ledger to read when no cursor is stored. |
| `POLL_INTERVAL_MS` | No | `5000` | Delay between poll cycles, in milliseconds. |
| `DATABASE_URL` | No | `./data/relay-state.json` | Private path to the local JSON state file. Remote database URLs are rejected. |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, or `error`. |

Configuration is validated once at startup by `src/config.ts`. Missing or
malformed values fail fast with an error that names each variable. See
`.env.example` for a template.

## Quick start

Requires Node.js 22.12.0 or newer.

```bash
npm install
cp .env.example .env
# Set the required variables in .env for your deployment.
npm run build
npm start
```

For local development with TypeScript execution:

```bash
npm run dev
```

## Testnet deployment values

Values from `orinex-core/deployments/testnet.json`:

| Value | Testnet |
| :--- | :--- |
| Network | `testnet` (`Test SDF Network ; September 2015`) |
| Soroban RPC | `https://soroban-testnet.stellar.org` |
| `orinex-core` contract ID | `CA43UELWFPN2YF2H77XIVCWR7KMBG66VHMKOOHO2YMD4Q5ODDGDRABZV` |
| Escrowed SEP-41 token | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |

The relay pins `@orinex-soroban/client` to the archive in `package.json` for
typed bindings, `DealStatus`, `MAX_FEE_BPS`, and `dealStatusName`.

## Dependencies

**Depends on `orinex-core`** for the escrow contract, its emitted event topics
and payloads, and the deployed contract ID in `deployments/testnet.json`.

**Depends on `orinex-client`** for typed `@orinex-soroban/client` bindings,
status values, fee constants, and network manifests. Update the pinned client
archive when the contract ABI or event schema changes.

## Stateful hosting topology

`orinex-relay` is a stateful worker. Run exactly one worker per contract and
state store.

```text
[ orinex-core contract ] -> Soroban RPC -> [ orinex-relay worker ]
                                                 |
                                          private DATABASE_URL
                                                 |
                                         [ state store ]
```

- **Same region.** Deploy the worker and its state store (local disk volume or
  private database service) in the same region to keep state reads/writes local
  and low-latency.
- **Private DB URL.** `DATABASE_URL` is private and must never be exposed
  publicly or logged. The current store is a local JSON state file and config
  validation rejects remote database URLs; mount a private persistent volume
  for it.
- **Single writer.** Do not run two workers against the same state store. The
  store serializes writes and uses atomic replace, but concurrent workers would
  race on the cursor.
- **Durability.** Back up the state file. Losing it forces a restart from
  `START_LEDGER` within the RPC retention window.
- **No secrets.** The relay does not sign transactions and needs no Stellar
  secret key. Keep RPC provider credentials in the host secret store.

## Repository structure

- `src/index.ts` — Service entrypoint and graceful shutdown.
- `src/config.ts` — Startup environment validation.
- `src/logger.ts` — Structured JSON logging.
- `src/store.ts` — Atomic cursor and indexed state persistence.
- `src/handlers.ts` — Idempotent contract event decoding and application.
- `src/poller.ts` — Soroban RPC `getEvents` polling loop and bounded backoff.
- `tests/handlers.test.ts` — Decoding, idempotency, store, and poller tests.
- `scripts/create-issues.sh` — Bulk `gh` issue creation for Wave backlog items.
- `scripts/set-metadata.sh` — Repository topics and branch protection guide.
- `scripts/release-v0.1.0.sh` — `v0.1.0` tag and GitHub release script.

## Contributing

See `CONTRIBUTING.md` for environment validation, structured logging,
idempotency test requirements, PR rules, and commit conventions. See
`SECURITY.md` for vulnerability reporting and secret handling.

## Maintainers

<table>
  <tr>
    <td align="center" width="200">
      <strong>Orinex</strong><br />
      <sub>Maintainer</sub><br /><br />
      <a href="https://github.com/Deyanju23">@Deyanju23</a><br />
      <a href="https://github.com/Orinex-Soroban/orinex-relay/issues">Issues &amp; requests</a>
    </td>
  </tr>
</table>

## Contributors

<a href="https://github.com/Orinex-Soroban/orinex-relay/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=Orinex-Soroban/orinex-relay" alt="Contributors" />
</a>

Made with [contrib.rocks](https://contrib.rocks).

## License

MIT — see `LICENSE`.

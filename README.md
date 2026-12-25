# orinex-relay

Off-chain Soroban RPC event poller, state indexer, and background worker for Orinex.

![CI](https://github.com/orinex-soroban/orinex-relay/actions/workflows/ci.yml/badge.svg)
![License](https://img.shields.io/badge/license-MIT-blue.svg)

## Overview

`orinex-relay` polls Soroban RPC ledger events emitted by `orinex-core`, decodes them using `@orinex-soroban/client`, and persists indexed state with cursor tracking for crash-safe restarts.

## Prerequisites

- Node.js 22.12+
- Access to a Soroban RPC endpoint
- Write access to the local state file path (default: `./data/relay-state.json`)

## Quick Start

```bash
npm install
cp .env.example .env
# Edit .env with your RPC URL, network passphrase, and contract ID
npm run build
npm start
```

## Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `STELLAR_NETWORK` | Yes | `testnet` or `mainnet` |
| `SOROBAN_RPC_URL` | Yes | Soroban RPC endpoint |
| `NETWORK_PASSPHRASE` | Yes | Stellar network passphrase |
| `CONTRACT_ID` | Yes | Deployed `orinex-core` contract ID (`C...`) |
| `START_LEDGER` | Yes | Initial ledger to poll when no cursor exists |
| `POLL_INTERVAL_MS` | No | Poll delay in ms (default: `5000`) |
| `DATABASE_URL` | No | Path to the local JSON state file (default: `./data/relay-state.json`) |
| `LOG_LEVEL` | No | `debug`, `info`, `warn`, or `error` |

## Repository Structure

- `src/index.ts` — Service entrypoint and graceful shutdown
- `src/config.ts` — Startup environment validation
- `src/logger.ts` — Structured logging
- `src/store.ts` — Cursor and indexed state persistence
- `src/handlers.ts` — Idempotent contract event handlers
- `src/poller.ts` — RPC event polling loop and backoff
- `tests/` — Event decoding and idempotency tests

## Contributing

See `CONTRIBUTING.md` for local testing and PR standards.

## Maintainers

| Name | Handle | Contact |
| :--- | :--- | :--- |
| Maintainer | `@handle` | Telegram / Email |

## License

MIT

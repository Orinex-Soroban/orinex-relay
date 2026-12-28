#!/usr/bin/env bash
# Create the v0.1.0 tag and GitHub release for orinex-relay.
#
# References the target orinex-core testnet deployment and the pinned
# orinex-client archive. Safe to re-run: an existing tag or release is
# reported instead of overwritten.
#
# Usage: ./scripts/release-v0.1.0.sh
#        REPO=owner/name ./scripts/release-v0.1.0.sh

set -euo pipefail

REPO="${REPO:-Orinex-Soroban/orinex-relay}"
TAG="v0.1.0"
RELEASE_TITLE="orinex-relay v0.1.0"

# Target deployment values from orinex-core/deployments/testnet.json.
TARGET_NETWORK="testnet"
TARGET_NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
TARGET_RPC_URL="https://soroban-testnet.stellar.org"
TARGET_CONTRACT_ID="CA43UELWFPN2YF2H77XIVCWR7KMBG66VHMKOOHO2YMD4Q5ODDGDRABZV"
TARGET_TOKEN_ID="CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"
TARGET_CORE_MANIFEST="https://github.com/Orinex-Soroban/orinex-core/blob/main/deployments/testnet.json"

# Pinned @orinex-soroban/client archive in package.json.
CLIENT_COMMIT="25d48cc04db1f6320ee07713e9094ceb4b950df2"
CLIENT_ARCHIVE="https://github.com/Orinex-Soroban/orinex-client/archive/${CLIENT_COMMIT}.tar.gz"

if ! command -v gh >/dev/null 2>&1; then
  echo "error: gh CLI is required" >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "error: git is required" >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "error: gh is not authenticated; run 'gh auth login'" >&2
  exit 1
fi

if [[ -f package.json ]]; then
  PACKAGE_VERSION="$(node -p "require('./package.json').version" 2>/dev/null || true)"
  if [[ -n "${PACKAGE_VERSION}" && "${PACKAGE_VERSION}" != "0.1.0" ]]; then
    echo "error: package.json version is ${PACKAGE_VERSION}, expected 0.1.0" >&2
    exit 1
  fi
fi

if git ls-remote --tags origin "refs/tags/${TAG}" | grep -q .; then
  echo "tag ${TAG} already exists on origin; skipping tag creation"
else
  if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
    echo "error: local tag ${TAG} exists but was not pushed; delete it or push it first" >&2
    exit 1
  fi
  echo "Creating annotated tag ${TAG}..."
  git tag -a "${TAG}" -m "${RELEASE_TITLE}: Soroban RPC event indexer for Orinex"
  echo "Pushing tag ${TAG}..."
  git push origin "refs/tags/${TAG}"
fi

if gh release view "${TAG}" --repo "${REPO}" >/dev/null 2>&1; then
  echo "release ${TAG} already exists:"
  gh release view "${TAG}" --repo "${REPO}" --json url --jq '.url'
  exit 0
fi

NOTES_FILE="$(mktemp)"
trap 'rm -f "${NOTES_FILE}"' EXIT

cat > "${NOTES_FILE}" <<EOF
# orinex-relay ${TAG}

Off-chain Soroban RPC event indexer and worker for the Orinex escrow contract.

## Ingestion

- Reads contract events only through Soroban RPC \`getEvents\` with ledger cursors.
- Decodes events idempotently by Soroban event id using typed values from
  \`@orinex-soroban/client\`.
- Commits applied state and cursor advance atomically.
- Uses bounded exponential backoff for transient RPC failures.
- No Horizon event-stream fallback.

## Target deployment

| Value | Target |
| :--- | :--- |
| Network | \`${TARGET_NETWORK}\` |
| Network passphrase | \`${TARGET_NETWORK_PASSPHRASE}\` |
| Soroban RPC URL | \`${TARGET_RPC_URL}\` |
| \`orinex-core\` contract ID | \`${TARGET_CONTRACT_ID}\` |
| Escrowed SEP-41 token | \`${TARGET_TOKEN_ID}\` |
| \`orinex-core\` manifest | ${TARGET_CORE_MANIFEST} |
| \`orinex-client\` archive | ${CLIENT_ARCHIVE} |

## Dependencies

- \`orinex-core\` — contract event schema and deployment manifest.
- \`orinex-client\` — typed bindings at commit \`${CLIENT_COMMIT}\`.

## Quick start

\`\`\`bash
npm install
cp .env.example .env
npm run build
npm start
\`\`\`

See \`README.md\` for environment variables and topology, \`CONTRIBUTING.md\`
for contributor rules, and \`SECURITY.md\` for reporting.
EOF

echo "Creating GitHub release ${TAG} in ${REPO}..."
gh release create "${TAG}" \
  --repo "${REPO}" \
  --title "${RELEASE_TITLE}" \
  --notes-file "${NOTES_FILE}" \
  --verify-tag

gh release view "${TAG}" --repo "${REPO}" --json url --jq '.url'

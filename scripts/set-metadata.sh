#!/usr/bin/env bash
# Set repository topics for orinex-relay and print the branch protection guide.
#
# Topics are idempotent (existing topics stay).
# Pass --apply-protection to also apply the documented branch protection rule
# (requires admin access to the repository).
#
# Usage: ./scripts/set-metadata.sh [--apply-protection]
#        REPO=owner/name ./scripts/set-metadata.sh

set -euo pipefail

REPO="${REPO:-Orinex-Soroban/orinex-relay}"
BRANCH="${BRANCH:-main}"
APPLY_PROTECTION=0

if [[ "${1:-}" == "--apply-protection" ]]; then
  APPLY_PROTECTION=1
elif [[ -n "${1:-}" ]]; then
  echo "usage: $0 [--apply-protection]" >&2
  exit 2
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "error: gh CLI is required" >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "error: gh is not authenticated; run 'gh auth login'" >&2
  exit 1
fi

TOPICS=(
  "stellar"
  "soroban"
  "indexer"
  "typescript"
  "nodejs"
  "orinex"
)

TOPIC_LIST="$(IFS=,; echo "${TOPICS[*]}")"

echo "Setting topics on ${REPO}: ${TOPIC_LIST}"
gh repo edit "${REPO}" --add-topic "${TOPIC_LIST}"

echo
echo "Current topics:"
gh repo view "${REPO}" \
  --json repositoryTopics \
  --jq '.repositoryTopics[].name' | sort

echo
cat <<'EOF'
Branch protection checks (documented for main)
------------------------------------------------
CI workflow:      .github/workflows/ci.yml
Workflow name:    CI
Job id:           verify
Job display name: Typecheck, test, build
Required check:   Typecheck, test, build

Recommended branch protection for main:
- Require a pull request before merging (at least 1 approval).
- Require status checks to pass before merging.
- Required status check: "Typecheck, test, build".
- Require branches to be up to date before merging.
- Require linear history.
- Do not allow force pushes or deletions.
- Enforce for administrators.

Apply with:
  ./scripts/set-metadata.sh --apply-protection
or manually:
  gh api -X PUT repos/Orinex-Soroban/orinex-relay/branches/main/protection \
    --input branch-protection.json
where branch-protection.json contains:
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["Typecheck, test, build"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": 1
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF

if [[ "${APPLY_PROTECTION}" -eq 1 ]]; then
  echo
  echo "Applying branch protection to ${REPO}@${BRANCH}..."
  gh api -X PUT "repos/${REPO}/branches/${BRANCH}/protection" --input - >/dev/null <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["Typecheck, test, build"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": 1
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
  echo "Branch protection applied."
else
  echo
  echo "Branch protection was not changed. Re-run with --apply-protection to apply it."
fi

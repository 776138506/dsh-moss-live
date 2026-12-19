#!/usr/bin/env bash
set -euo pipefail

: "${GH_TOKEN:?Add the MARKET_PAT repository secret before releasing}"
: "${PACKAGE:?Missing npm package name}"
: "${VERSION:?Missing release version}"
: "${SOURCE_REPO:?Missing source repository}"
: "${MARKET_UPSTREAM:?Missing market upstream}"
: "${MARKET_FORK:?Missing market fork}"

fork_owner=${MARKET_FORK%%/*}
branch="update-${PACKAGE}-${VERSION}"
entry="plugins/${PACKAGE//@/__}.json"
head="${fork_owner}:${branch}"

existing=$(gh pr list --repo "$MARKET_UPSTREAM" --state open --head "$head" --json url --jq '.[0].url // empty')
if [ -n "$existing" ]; then
  echo "Market upgrade PR already exists: $existing"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
gh repo clone "$MARKET_UPSTREAM" "$work/market" -- --depth 1
cd "$work/market"
git checkout -b "$branch"

PACKAGE="$PACKAGE" VERSION="$VERSION" ENTRY="$entry" node <<'NODE'
const fs = require('node:fs')
const file = process.env.ENTRY
const source = fs.readFileSync(file, 'utf8')
const entry = JSON.parse(source)
if (entry.name !== process.env.PACKAGE) throw new Error(`Unexpected market entry: ${entry.name}`)
const versions = source.match(/"version"\s*:\s*"[^"]+"/g) || []
if (versions.length !== 1) throw new Error(`Expected one version field, found ${versions.length}`)
fs.writeFileSync(file, source.replace(/"version"\s*:\s*"[^"]+"/,
  () => `"version": "${process.env.VERSION}"`))
NODE

if git diff --quiet -- "$entry"; then
  echo "The market already points to $PACKAGE@$VERSION"
  exit 0
fi

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git add -- "$entry"
git commit -m "Update $PACKAGE to $VERSION"

gh auth setup-git
git remote add fork "https://github.com/$MARKET_FORK.git"
git push --force-with-lease fork "$branch"

gh pr create \
  --repo "$MARKET_UPSTREAM" \
  --base main \
  --head "$head" \
  --title "Update $PACKAGE to $VERSION" \
  --body "$(cat <<EOF
Updates \`$PACKAGE\` from the pinned version to [\`$VERSION\`](https://www.npmjs.com/package/$PACKAGE/v/$VERSION).

Source: https://github.com/$SOURCE_REPO/tree/v$VERSION

The npm package was published by the tag-triggered release workflow. Market checks should validate the exact tarball and auto-merge when they pass.
EOF
)"

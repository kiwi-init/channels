#!/usr/bin/env bash
set -uo pipefail
SHA="${1:?sha}"
REF="${2:?ref}"
BRANCH="${3:-main}"
REPO="${GITHUB_REPOSITORY:?}"
LEGS='["ci / repo / static","ci / test / unit, 1/3","ci / test / unit, 2/3","ci / test / unit, 3/3","ci / test / flows, 1/2","ci / test / flows, 2/2","ci / build / bundles, app","ci / build / bundles, ui-a","ci / build / bundles, ui-b","ci / build / doc, send","ci / build / doc, edit","ci / build / fuzz","ci / desktop / mac","ci / desktop / linux, ubuntu-24.04","ci / cli / macos","ci / ci-ok","desktop / linux, ubuntu-26.04"]'
die() { echo "::error::$*"; echo "Recovery: re-run the failed legs of the push to $BRANCH at $SHA (Depot CI for the ci / legs, GitHub Actions' ci-github for desktop / linux, ubuntu-26.04), then re-run this ci-green job."; exit 1; }
url="https://github.com/$REPO/commit/$SHA/checks"
deadline=$(( $(date +%s) + 45*60 ))
while :; do
  runs=$(gh api --paginate "repos/$REPO/commits/$SHA/check-runs?filter=latest&per_page=100" --jq '.check_runs[] | {name, status, conclusion}' | jq -s '.') || die "could not list the check runs on $SHA"
  missing=$(jq -rn --argjson legs "$LEGS" --argjson runs "$runs" '$legs - ($runs | map(.name)) | join(", ")')
  pending=$(jq -rn --argjson legs "$LEGS" --argjson runs "$runs" '[$runs[] | select(.name as $n | $legs | index($n)) | select(.status != "completed") | .name] | join(", ")')
  [ -z "$missing" ] && [ -z "$pending" ] && break
  [ "$(date +%s)" -lt "$deadline" ] || die "the push to $BRANCH at $REF's commit $SHA has not finished every leg within 45 minutes; missing: ${missing:-none}; running: ${pending:-none}"
  sleep 60
done
bad=$(jq -rn --argjson legs "$LEGS" --argjson runs "$runs" '$runs[] | select(.name as $n | $legs | index($n)) | select(.conclusion != "success") | "\(.name): \(.conclusion)"')
if [ -n "$(printf '%s' "$bad" | tr -d '[:space:]')" ]; then
  printf 'refusing: not every expected leg is green on %s\n%s\n' "$url" "$bad"
  die "the release gate refuses to build or publish $REF"
fi
printf 'every expected leg green on %s\n' "$url"

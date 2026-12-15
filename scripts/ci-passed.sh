#!/usr/bin/env bash
set -uo pipefail
SHA="${1:?the commit}"
shift
[ $# -gt 0 ] || { echo "::error::name at least one check run"; exit 1; }
REPO="${GITHUB_REPOSITORY:?}"
deadline=$(( $(date +%s) + ${CI_PASSED_MINUTES:-50} * 60 ))
for check in "$@"; do
  name=$(jq -rn --arg c "$check" '$c | @uri')
  while :; do
    got=$(gh api "repos/$REPO/commits/$SHA/check-runs?filter=latest&check_name=$name" --jq '.check_runs[0] | "\(.status) \(.conclusion)"') || { echo "::error::could not read $check on $SHA"; exit 1; }
    case "$got" in
      "completed success") echo "$check passed on $SHA"; break ;;
      completed*) echo "::error::$check on $SHA: ${got#completed }"; exit 1 ;;
    esac
    [ "$(date +%s)" -lt "$deadline" ] || { echo "::error::$check did not pass on $SHA within ${CI_PASSED_MINUTES:-50} minutes (${got:-no check run})"; exit 1; }
    sleep 60
  done
done

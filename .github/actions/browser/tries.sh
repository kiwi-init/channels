#!/usr/bin/env bash
set -uo pipefail
LIMIT="${1:?seconds for each try}"
WHAT="${2:?what is installed}"
shift 2
TRIES=3
code=1
for try in 1 2 3; do
  echo "$WHAT: try $try of $TRIES, at most $LIMIT s"
  began=$SECONDS
  TRY="$try" timeout --kill-after=10 "$LIMIT" "$@" && exit 0
  code=$?
  case "$code" in
    124 | 137) why="was stopped after $((SECONDS - began)) s" ;;
    *) why="failed with exit code $code after $((SECONDS - began)) s" ;;
  esac
  echo "::warning::$WHAT: try $try of $TRIES $why"
done
echo "::error::$WHAT: not installed, all $TRIES tries failed or took longer than $LIMIT s. This says nothing about the change; run the job again."
exit "$code"

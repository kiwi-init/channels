#!/usr/bin/env bash
set -euo pipefail
MIRRORS="${APT_MIRRORS:-/etc/apt/apt-mirrors.txt}"
if [ "${TRY:-1}" -gt 1 ]; then
  if [ -f "$MIRRORS" ] && grep -q '//archive\.ubuntu\.com/' "$MIRRORS"; then
    sed -i '/azure\.archive\.ubuntu\.com/d' "$MIRRORS"
    echo "The packages now come from archive.ubuntu.com, without Azure's mirror"
  fi
  dpkg --configure -a
fi
exec bunx playwright-core install-deps "$@"

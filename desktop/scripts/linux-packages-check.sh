#!/usr/bin/env bash
set -eo pipefail

usage="usage: linux-packages-check.sh DIR [x86_64|aarch64]"
dir=${1:?$usage}
arch=${2:-x86_64}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$dir"

bun "$here/appimage-squashfs.ts" .
img=$(ls Channels-*-linux-"$arch".AppImage)
"./$img" --appimage-extract > /dev/null
for p in AppRun channels-desktop.desktop channels-desktop.png Channels/bin/launcher Channels/bin/electrobun-launcher Channels/bin/bun Channels/Resources/kiwi.js Channels/Resources/tmux Channels/Resources/libghostty-vt.so Channels/Resources/app/bun/index.js Channels/Resources/app/bun/keys.js Channels/Resources/app/bun/message-box.js Channels/Resources/app/page/index.html Channels/Resources/app/views/internal/assets usr/share/icons/breeze-dark/apps/16/channels-desktop.svg usr/share/icons/breeze-dark/apps/22/channels-desktop.svg usr/share/icons/breeze-dark/apps/32/channels-desktop.svg usr/share/icons/breeze-dark/apps/48/channels-desktop.svg; do
  [ -e "squashfs-root/$p" ] || { echo "$img lacks $p"; exit 1; }
done
for p in Channels/bin/bspatch Channels/bin/zig-zstd Channels/Resources/uninstall Channels/Channels.desktop Channels/Resources/app/views/internal/index.html; do
  [ ! -e "squashfs-root/$p" ] || { echo "$img carries $p, which it leaves out"; exit 1; }
done
probe=$(mktemp -d)
cp squashfs-root/Channels/bin/launcher "$probe/launcher"
printf '#include <stdio.h>\nextern char **environ;\nint main(void) { for (char **e = environ; *e; e++) puts(*e); return 0; }\n' > "$probe/env.c"
cc -O2 -o "$probe/electrobun-launcher" "$probe/env.c"
seen=$(env -i HOME=/home/ana DISPLAY=:0 LD_PRELOAD=/tmp/evil.so LD_LIBRARY_PATH=. BUN_OPTIONS=--preload=/tmp/evil.ts NODE_OPTIONS=--require=/tmp/evil.js GTK_MODULES=evil XDG_RUNTIME_DIR=/run/user/1000 "$probe/launcher")
want=$(printf 'HOME=/home/ana\nDISPLAY=:0\nXDG_RUNTIME_DIR=/run/user/1000\nBUN_RUNTIME_TRANSPILER_CACHE_PATH=0')
[ "$seen" = "$want" ] || { echo "the built bin/launcher passed on:"; echo "$seen"; exit 1; }
seen=$(env -i HOME=/home/ana WAYLAND_DISPLAY=wayland-0 XDG_ACTIVATION_TOKEN=kwin-42 "$probe/launcher")
want=$(printf 'HOME=/home/ana\nWAYLAND_DISPLAY=wayland-0\nXDG_ACTIVATION_TOKEN=kwin-42\nDESKTOP_STARTUP_ID=kwin-42\nBUN_RUNTIME_TRANSPILER_CACHE_PATH=0')
[ "$seen" = "$want" ] || { echo "with only XDG_ACTIVATION_TOKEN (as Plasma launches), bin/launcher passed on:"; echo "$seen"; exit 1; }
seen=$(env -i HOME=/home/ana DESKTOP_STARTUP_ID=gnome-7_TIME99 XDG_ACTIVATION_TOKEN=gnome-7_TIME99 "$probe/launcher")
want=$(printf 'HOME=/home/ana\nDESKTOP_STARTUP_ID=gnome-7_TIME99\nXDG_ACTIVATION_TOKEN=gnome-7_TIME99\nBUN_RUNTIME_TRANSPILER_CACHE_PATH=0')
[ "$seen" = "$want" ] || { echo "with both launch tokens (as GLib launches), bin/launcher passed on:"; echo "$seen"; exit 1; }
seen=$(env -i HOME=/home/ana DESKTOP_STARTUP_ID= XDG_ACTIVATION_TOKEN=kwin-43 "$probe/launcher")
want=$(printf 'HOME=/home/ana\nXDG_ACTIVATION_TOKEN=kwin-43\nDESKTOP_STARTUP_ID=kwin-43\nBUN_RUNTIME_TRANSPILER_CACHE_PATH=0')
[ "$seen" = "$want" ] || { echo "with an empty DESKTOP_STARTUP_ID and a Wayland token, bin/launcher passed on:"; echo "$seen"; exit 1; }
rm -rf "$probe" squashfs-root
echo "checked: $img; bin/launcher keeps the app's environment to its allowlist and gives GTK the launch token as DESKTOP_STARTUP_ID"

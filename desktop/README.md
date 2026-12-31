# Channels desktop app (Electrobun shell)

The app half of 0.11: it holds the person key, every channel identity, and
paired computers, and hosts `ui/`'s build. Admin lives here; the CLI is for
agents.

## Run

```sh
bun install && cd desktop && bun run start:eb
```

This expects `../ui/dist` built (`bun run ui:build` in the repo root); without it the
window says so. Closing the window keeps the app in the tray (background auto-approval); Quit lives in the
tray menu.

## Electrobun shell

The app runs on Electrobun and the system web view (issue #757): WebKit on Apple silicon
Macs, WebKitGTK on Linux. Electron left the repo in T580; Intel Macs keep Electron's last
build (0.27.4), which no longer updates.

```sh
bun run ui:build && cd desktop && bun run start:eb   # dev build, opened
bun run build:eb                                      # release-eb/: the stable build; scripts/eb-size.ts measures the plain .app we ship
bun run typecheck:eb                                  # fetches the devkit into .hutch/, then tsrs
```

- `scripts/eb.ts` — every Electrobun command goes through it (`start:eb`, `build:eb`,
  `typecheck:eb`). It runs only the Hutch whose archive and files `electrobun-pins.json`
  pins, downloaded from the pinned URL, so the npm shim never falls back to an unpinned
  installer. `eb-pre-build.ts` refuses a build that didn't start this way, or whose devkit
  (bundled into the main process) isn't the pinned one; `eb-post-build.ts` checks every
  Electrobun file that ships against its pin, and lets nothing unpinned into
  `Contents/MacOS` on a Mac or `bin/` on Linux, so a swapped core fails the build.
  `eb-pins-check.ts linux-arm64` checks that core's files on every Linux CI run, since only
  the release's `desktop-linux-eb-arm64` job builds there. A new Electrobun means new pins (`eb-bump.ts --version X`), reviewed like code.
- `electrobun.config.ts` — Electrobun 2.0.4, pinned exact, `mainProcess: "bun"`. A build
  is `com.kiwiinit.channels.dev` unless `CHANNELS_EB_RELEASE=1` (the release) or
  `CHANNELS_EB_IDENTIFIER` (a test's own id) says otherwise, so a local run never shares
  state with an installed Channels; a `CHANNELS_EB_TEST=1` build is always
  `com.kiwiinit.channels.test`, on the dev channel only.
- `src/main-eb.ts` — only the order things start in: one instance, the native guards
  (`native-eb.ts`), the store (`store-open-eb.ts`), the keys Worker (`keys-start-eb.ts`), the
  window (`window-eb.ts`), the test build's driver (`test-build-eb.ts`), then app life and
  updates (`life-updates-eb.ts`). Each feature's wiring lives in its own module, so pull requests that
  add features don't all edit one file.
- `src/window-eb.ts` — the window. The page is `ui/dist/index.html` with `csp(relay)` from
  `guard.ts` as a `<meta>` first in `<head>` (found by the page's structure, and checked at
  build time), kept in memory and served at `views://internal/index.html` (Electrobun's
  scheme sends fixed headers, so no CSP header). The template sits outside `views/`, so no
  copy of the page is served without its CSP; the rest of `ui/dist` is under
  `views/internal/`. Navigation stays on that one page (its hash and query); before the
  page loads, a canary navigation proves the rules took effect, and any navigation they
  should have refused closes the app. Links and `window.open` go to the browser through
  `open.ts`.
- `native/macos/kiwi-shell.m` — built into the app by `scripts/eb-post-build.ts`: denies
  the microphone, camera and location that Electrobun's WebKit delegate grants our page,
  lets only downloads of the page's own `blob:` and `data:` URLs through (Electrobun would
  save any download into Downloads, past the navigation rules), cancels every navigation
  but the page in Electrobun's own navigation delegate, before load (rules the page's
  internal RPC could change don't decide it), and sets the window's
  minimum size and background on the main thread. The shell opens no window if any of
  these patches can't apply.

- Release, Mac (`.github/workflows/release-build.yml`, job `desktop-mac-eb`): the plain
  `Channels.app` from the build's payload, signed with the Developer ID (Bun alone gets the
  JIT entitlements), notarized and stapled, as `Channels-<version>-mac-arm64.zip` (ditto,
  `Channels.app` at its root, the name the Electron app's updater asks for) and `.dmg`, the app at
  most 120 MB and each archive at most 60 MB (`scripts/eb-release.ts`). `scripts/eb-update-rehearsal.ts` installs the last
  Electron arm64 release and runs its updater's own steps on the new zip, then opens the
  swapped app. `scripts/eb-driver-check.ts --release` fails if the zip or the dmg carries
  test-only code, or if `CHANNELS_EB_TEST` is set. Every tag ships it; there is no Intel
  Mac build. Never launch a release-id
  build on a Mac with Channels installed: macOS keeps its preferences and WebKit data under
  the real home whatever `HOME` says.

- Release, Linux (jobs `desktop-linux-eb` on ubuntu-24.04 and `desktop-linux-eb-arm64` on
  ubuntu-24.04-arm, the oldest glibc each runs on): `Channels-<version>-linux-x86_64.AppImage`
  and `Channels-<version>-linux-aarch64.AppImage` (`scripts/package-linux.ts`), each checked by
  `eb-driver-check.ts --release` and `scripts/linux-packages-check.sh`, probed extracted
  (`scripts/package-probe.ts`) and started under Xvfb. An arm64 install updates from the
  aarch64 file (`swapAsset` in `src/update-asset.ts`). Linux support is Arch only: there is
  no .deb, and CI checks the AppImage on a stock Arch container (`scripts/distro-check`).
  There is no pacman package either: it would lose the AppImage's self-update and gain
  nothing, since the app already uses Arch's own WebKitGTK.

## Electron shell (moving over, spec #17)

The app is moving to Electron, beside Electrobun until the release switch (T66). Today it is
a dev shell only:

```sh
bun run ui:build && cd desktop && bun run start:el          # opens the app
bun run start:el -- --v2                                    # opens the v2 shell
KIWI_EL_RELAY=http://127.0.0.1:8787 KIWI_EL_DATA=/tmp/el bun run start:el   # an isolated relay and data folder
```

- `src/main-el.ts` — one instance, the page on `app://channels/index.html` served from
  `ui/dist` by `protocol.handle` with `csp(relay)` as a real header (`src/el-page.ts`), the
  keys Worker, and the window. Navigation stays on that page (its query and hash too, so
  `?v2` works); links, `window.open` and any other navigation go to the browser; every
  permission but a sanitized clipboard write is denied; only the page's own `blob:` and
  `data:` downloads go through; no `<webview>`. The renderer is sandboxed with context
  isolation and no Node. The window shows when its page is ready, or after 8 seconds
  (`src/first-show.ts`). A keyring that hasn't answered after 2 seconds opens it on the
  page that says so (`src/keyring-wait.ts`).
- `src/preload-el.ts` — `window.kiwi` from `calls.ts`' `makeBridge` over IPC
  (`src/el-bridge.ts`); main answers only the page's top frame.
- `src/host-el.ts` — the `Host` (`host.ts`) on Electron's APIs.
- `scripts/el.ts` — builds main, preload and the keys Worker into `release-el/dev` and runs
  Electron on it, with its Kiwi home under `release-el/`, whatever `KIWI_HOME` says, so it never adopts the
  daemon of the Channels you use. `--kiwi-home=<folder>` names another one.

The store is sealed like Electrobun's (`src/keys-el.ts`): on a Mac its key is the keychain item named
for the bundle id, on Linux and Windows `Channels`/`store-key` once packaged. The dev shell uses
`com.kiwiinit.channels.dev` and its own data folder, so it never opens the installed app's store;
`KIWI_EL_TEST_STORE=1` keeps a plain JSON store instead. The keys Worker runs in a utilityProcess.

The page's own storage (drafts and their images, theme, language, layouts) comes over from the
Electrobun app once, at the first start, before the page loads (`src/old-page*.ts`). Each system keeps
it elsewhere: WebKit's SQLite files on a Mac and Linux, WebView2's profile on Windows, which a hidden
Chromium window reads from a copy. The old files are never changed, a value the new app already has
is never replaced, and `old-page.json` in the data folder says which parts are done. What came over, or
didn't, is a line in `logs/main.log`. With `KIWI_EL_DATA` set nothing is looked for;
`KIWI_EL_OLD_PAGE=<folder>` names an older page's storage to bring over instead, a WebKit
`WebsiteDataStore/<id>` folder or a Chromium profile:

```sh
KIWI_EL_DATA=$(mktemp -d) KIWI_EL_OLD_PAGE=/tmp/old-profile bun run start:el
```

`bun scripts/el-keychain-acl.ts` (macOS, a Developer ID in the keychain) signs a keychain probe as the
Electrobun side and an Electron app, both with the same Team ID and a test bundle id, and checks that each
reads the other's item without a prompt, while another bundle id of the same team gets a prompt.

### Packing the Electron app

`bun scripts/el-pack.ts --platform mac|linux|win --arch x64|arm64 --kind release|test|dev` (after
`bun run ui:build`) packs with electron-builder into `release-el/out`, under the names the updater
already asks for:

| Platform | Assets |
|---|---|
| Mac | `Channels-<v>-mac-<arch>.zip` (ditto, `Channels.app` at its root) and `.dmg` |
| Linux | `Channels-<v>-linux-x86_64.AppImage`, `Channels-<v>-linux-aarch64.AppImage` |
| Windows | `Channels-<v>-windows-x64-Setup.zip` (holds `Channels-Setup.exe`, NSIS, per user) |

- **In the app**: the kiwi CLI ships as `kiwi.zst`. On Linux, `secret-tool` is bundled too.
- **Fuses**: RunAsNode, NODE_OPTIONS and inspect arguments are off; asar integrity and only-from-asar are on.
- **Environment**: test and dev builds read `KIWI_EL_*`; a release build ignores all of it.
- **Signing**: `EL_SIGN=1` signs with the keychain's Developer ID. Notarizing happens when `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` are set.
- **Updating from the released app**: `scripts/update-keeps.ts` installs the last stable Electrobun app
  (`RELEASED_STABLE` in `release-build.yml`) and makes an account, a channel, a message, three settings and a draft with
  a picture through the app's own window. It puts the new build in place with that version's own install step (on
  Windows, the new installer), starts it twice, fails if anything is missing, and sends the draft. It doesn't cover the
  search for an update, the download, or the signature on `SHA256SUMS`. It replaces the keychain, the app and its data
  and takes over the screen, so it runs only on a machine GitHub made for one run, where Channels has never been. It
  knows the released files by their checksums (`RELEASED_SHA256`), which change together with `RELEASED_STABLE`.
  - Linux and Windows: the job `update-keeps` in `release-build.yml`. Publishing waits for it.
  - Mac: by hand, between two published versions, because only a signed app can read what the released one kept in the
    keychain: `gh workflow run ci.yml --ref v2 -f jobs=update-keeps-mac -f release=2026.12.13-rc.2`. No release waits for it.
- **Size budgets**: as installed, 300 MB (Mac `.app`, Linux AppImage) and 400 MB (Windows); each download, 160 MB.
- **CI**: `gh workflow run ci.yml -f jobs=desktop-el-pack` packs test builds on all four.
- **AppImage runtime**: the static one (`toolsets.appimage` in `scripts/el-pack.ts`), so it opens with `fuse3` alone. electron-builder's default needs `libfuse.so.2`, which Ubuntu 24.04 and others don't install.

## Layout

- Identity (`generateIdentity`) and pairing (`newSecret`/`pairCode`/`openMailbox`/`answerPair`)
  are imported from `@kiwi/core` (`packages/core`) and bundled into the app: one scheme, no
  copies.
- `src/preload-eb.ts` — the page's `window.kiwi` (see `src/bridge.ts` for the shape).
- `src/bridge.ts` — the shared bridge type; renderer-neutral, no node imports.
- `src/daemon-client.ts` — the local socket client (`hello`, `adopt`) and the JSON wire
  shape the daemon side must match (documented at the top of the file); starting the daemon
  on the app's relay (`spawnDaemon`).
- `src/updater.ts` — checks GitHub releases for a newer app.
- `src/linux-entry.ts` — on every start from an AppImage, keeps the person's
  `channels-desktop.desktop`, its hicolor icons and the `kiwi://` default pointed at that
  AppImage (the app menu, links and the dock badge need them); with no `fusermount` the
  entry extracts and runs it.
- `src/move.ts` — moves a download over the file it replaces, across filesystems too (the
  AppImage update).
- `build/channels.icon` — the app icon, made in Apple's Icon Composer, and `build/tray.svg`
  — its one-color tray mark. `bun desktop/scripts/icons.ts` (on a Mac with Icon Composer;
  `ICTOOL` points at its `ictool` if it isn't in `/Applications`) makes `build/Assets.car`
  (macOS 26 draws it as Liquid Glass, with its dark, clear and tinted looks; the app carries
  it with `CFBundleIconName`), the fallback `build/icon.icns` for older macOS and
  `build/icons/NxN.png` for Linux and the window (the Default look, inset to the Mac icon
  grid), the macOS tray template PNGs (`@2x`, drawn at 16 points), and Linux's
  `assets/channels-tray-symbolic.svg`. On Linux,
  `native/linux/kiwi-shell.c` names the program `channels-desktop`, so Wayland matches the
  window's app_id to `channels-desktop.desktop` and finds its icon.

## Renderer relay URL

In the app, `ui/` takes the relay from `window.kiwi.relayUrl` (main's store, through
the preload) and never from the page's URL: the sign-in token goes wherever the relay
is. The app loads `views://internal/index.html`. In a browser, `ui/` takes `?relay=`,
else `location.origin` when served by a relay.

## Typecheck / build

```sh
cd desktop && bunx tsrs --noEmit   # shared modules and scripts
bun run typecheck:eb              # the Electrobun shell (*-eb.ts)
bun run build:eb                  # release-eb/: the stable build
```

The release workflow (`.github/workflows/release.yml`) ships the Electrobun app above for
Apple silicon Macs and Linux. There is no Intel Mac or Windows app.

## Linux screenshots from a Mac (wlroots, as Hyprland runs it)

`scripts/wlroots-check/sway.sh` runs the test build in a Wayland-only headless sway, the
wlroots family Hyprland (Omarchy) belongs to, checks tiling, floating, scale 2 and closing,
and leaves a PNG of each state with `results.json` in the folder it is given. CI runs it on
Ubuntu 26.04 and keeps the PNGs as the `wlroots-check` artifact.

On an Apple silicon Mac, run it in an Ubuntu 26.04 arm64 VM (UTM or Lume). Hutch, the
devkit and the app's files, `bin/bun` too, are pinned for linux-arm64, and the release's
`desktop-linux-eb-arm64` job builds there.

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev libpipewire-0.3-dev \
  bubblewrap xdg-dbus-proxy dbus sway grim python3-gi gir1.2-gtk-3.0 gir1.2-gdkpixbuf-2.0
bun install && bun run ui:build && bun scripts/build-cli.ts --js dist/kiwi.js
cd desktop && bun run prepare:eb && CHANNELS_EB_TEST=1 bun scripts/eb.ts build --env=dev && cd ..
bash desktop/scripts/wlroots-check/sway.sh desktop/release-eb/build/dev-linux-*/*/ /tmp/wlroots
```

An agent on the Mac runs the last line over `ssh` and copies `/tmp/wlroots/*.png` back with
`scp`. For Hyprland itself, an Omarchy VM on Arch Linux ARM:
https://cua.ai/docs/how-to-guides/lume/run-omarchy-arm64

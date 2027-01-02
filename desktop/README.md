# Channels desktop app

The app half of 0.11: it holds the person key, every channel identity, and
paired computers, and hosts `ui/`'s build. Admin lives here; the CLI is for
agents.

## Run

```sh
bun install && bun run ui:build && cd desktop && bun run start:el          # opens the app
KIWI_EL_RELAY=http://127.0.0.1:8787 KIWI_EL_DATA=/tmp/el bun run start:el   # an isolated relay and data folder
```

Closing the window keeps the app in the tray (background auto-approval); Quit lives in the
tray menu.

- Never launch a release-id build on a Mac with Channels installed: macOS keeps its
  preferences under the real home whatever `HOME` says.

## Electron shell

- `src/main-el.ts` — one instance, the page on `app://channels/index.html` served from
  `ui/dist` by `protocol.handle` with `csp(relay)` as a real header (`src/el-page.ts`), the
  keys Worker, and the window. Navigation stays on that page (its query and hash
  too); links, `window.open` and any other navigation go to the browser; every
  permission but a sanitized clipboard write is denied; only the page's own `blob:` and
  `data:` downloads go through; no `<webview>`. The renderer is sandboxed with context
  isolation and no Node. The window shows when its page is painted or says that its first
  screen is there (a hidden window on Wayland may never paint it), or after 8 seconds
  (`src/first-show.ts`). A keyring that hasn't answered after 2 seconds opens it on the
  page that says so (`src/keyring-wait.ts`).
- `src/preload-el.ts` — `window.kiwi` from `calls.ts`' `makeBridge` over IPC
  (`src/el-bridge.ts`); main answers only the page's top frame.
- `src/host-el.ts` — the `Host` (`host.ts`) on Electron's APIs.
- `scripts/el.ts` — builds main, preload and the keys Worker into `release-el/dev` and runs
  Electron on it, with its Kiwi home under `release-el/`, whatever `KIWI_HOME` says, so it never adopts the
  daemon of the Channels you use. `--kiwi-home=<folder>` names another one.

The store is sealed (`src/keys-el.ts`): on a Mac its key is the keychain item named
for the bundle id, on Linux and Windows `Channels`/`store-key` once packaged. The dev shell uses
`com.kiwiinit.channels.dev` and its own data folder, so it never opens the installed app's store;
`KIWI_EL_TEST_STORE=1` keeps a plain JSON store instead. The keys Worker runs in a utilityProcess.

The page's own storage (drafts and their images, theme, language, layouts) comes over from the
older Electrobun app once, at the first start, before the page loads (`src/old-page*.ts`). Each system keeps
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
older app's side and an Electron app, both with the same Team ID and a test bundle id, and checks that each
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

- **In the app**: the kiwi CLI ships as `kiwi.zst`. On Linux, `secret-tool` is bundled too, with the three libraries it needs beyond Electron's own (`secret-tool-libs`), which it uses only where the computer has none.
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
    keychain: `gh workflow run ci.yml --ref v2 -f jobs=update-keeps-mac -f release=2026.12.14-rc.3`. No release waits for it.
- **Size budgets**: as installed, 300 MB (Mac `.app`, Linux AppImage) and 400 MB (Windows); each download, 160 MB.
- **CI**: `gh workflow run ci.yml -f jobs=desktop-el-pack` packs test builds on all four.
- **AppImage runtime**: the static one (`toolsets.appimage` in `scripts/el-pack.ts`), so it opens with `fuse3` alone. electron-builder's default needs `libfuse.so.2`, which Ubuntu 24.04 and others don't install.

## Layout

- Identity (`generateIdentity`) and pairing (`newSecret`/`pairCode`/`openMailbox`/`answerPair`)
  are imported from `@kiwi/core` (`packages/core`) and bundled into the app: one scheme, no
  copies.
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
  grid) and the tray PNGs (`@2x`, drawn at 16 points). `desktopName` in `scripts/el.ts` names
  the program `channels-desktop`, so Wayland matches the window's app_id to
  `channels-desktop.desktop` and finds its icon.

## Renderer relay URL

In the app, `ui/` takes the relay from `window.kiwi.relayUrl` (main's store, through
the preload) and never from the page's URL: the sign-in token goes wherever the relay
is. The app loads `app://channels/index.html`. In a browser, `ui/` takes `?relay=`,
else `location.origin` when served by a relay.

## Typecheck / build

```sh
cd desktop && bunx tsrs --noEmit
```

The release workflow (`.github/workflows/release.yml`) ships what `el-pack.ts` packs
for Apple silicon Macs, Linux and Windows.

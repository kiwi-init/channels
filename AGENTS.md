# AGENTS.md

## Our Philosophy 

- Optimism beats everything.
- We must refuse to confuse working/done with good.
- Ambition, creativity, boldness. 

and the most important of them all: we can fix everything! 

## How to work

- Run the tests for what you changed, once. Run the full suite once at the end.
- Don't benchmark, compare old and new, or re-run passing tests unless asked.
- Do what was asked. List other work worth doing at the end and leave it alone.
- For a bug that's hard to reproduce, or a risky change like a migration, check as much as you need to.
- Do independent thinking. Don't just blindly trust/obey other bots.

## Code

- No comments in code: the codebase is all the context you need. One exception: a comment inside a `catch` block, saying why the error is ignored or handled that way. Tool directives (`@ts-expect-error`, `@ts-ignore`, `oxlint-disable`, `eslint-disable`, `type: ignore`, `noqa`, `pragma` etc.) stay forbidden. CI does not check this; review does.
- UI work follows `DESIGN.md` (theme, colors, radius, typography, motion).

## Run and test the app

Everything below runs headless, so an agent in a cloud container can see and drive the app end to end.

`KIWI_CLI=rust` packs the CLI that releases ship; without it `el-pack.ts` packs the old TypeScript one. On Linux it needs zig, cargo-zigbuild and the musl target: `.github/actions/rust-cli/action.yml` has the install steps.

- Look at it: `bun run ui:dev`, then open `http://localhost:5175/?demo` (a demo channel with agents, rooms and asks, no relay needed) or `/?shot=<name>` for one prepared screen (names in `ui/src/demo/shots.ts`). The dev server keeps to a scratch home under `~/.cache/kiwi-ui-dev` and prints which one, so it never touches your own daemon, agents or keys. To work with real agents, ask for it: `KIWI_DEV_HOME=~/.kiwi bun run ui:dev` uses that home and starts its agents again.
- Shoot it: `bun run ui:build && bun run shots:ui -- --only <name> <folder>` writes a PNG per shot into `<folder>` (keep it outside the repo). Add `--forced-colors` to see each shot the way Windows high contrast draws it (`<name>-<theme>-forced.png`): a state shown only by a background or a shadow disappears there.
- Show it to a person without a laptop: `bun scripts/preview-site.ts` builds `preview-site/`, the same demo with relative paths, which any static host serves from any folder. Cloud sessions publish it as a private claude.ai artifact (index.html first, at most 256 files a call) and share that link instead of asking for `ui:dev` on someone's machine.
- Check accessibility: `bun scripts/ui-axe.ts [--only <name>,<name>]` runs axe-core over the demo shots and lists each broken rule with the shots and elements that break it.
- See inside the packaged desktop app: after `bun run ui:build && KIWI_CLI=rust bun desktop/scripts/el-pack.ts --platform linux --arch x64 --kind test`, open `desktop/release-el/out/linux-unpacked/channels --no-sandbox --remote-debugging-port=9333` under `xvfb-run -a` with `HOME` set to a fresh `mktemp -d`. A Bun script then reaches the live page with Playwright's `chromium.connectOverCDP("http://127.0.0.1:9333")` and can collect console errors, take screenshots, measure elements, or read the accessibility tree through a CDP session (`Accessibility.getFullAXTree`). What the window tells the desktop (`WM_CLASS`, `_NET_WM_ICON`) shows in `xprop -id <window>`, where `xwininfo -root -tree` gives the id and `apt-get install x11-utils` provides both. Stop the app with `pkill -f <that home>` so its daemon goes too.
- Check the packed app's window with a real pointer and keyboard: after `bun desktop/scripts/el-pack.ts --platform linux --arch x64 --kind test`, `bun desktop/scripts/el-window-check.ts desktop/release-el/out/linux-unpacked/channels <folder>` (needs `xvfb`, `openbox`, `xdotool`, `x11-utils` and `dbus-run-session`) creates a channel, writes, opens a link, presses the window's own buttons, opens join links and starts an app that can't start. With `weston` installed it also starts the app on Wayland. It starts a screen of its own and never uses yours. What a failed step leaves is in `<folder>`. CI runs it in `footprint`, which a PR that only touches `ui/` doesn't start: when you change the top bar or the window's buttons, run it by hand (`gh workflow run footprint.yml --ref <branch>`).
- Check the Linux app on a real KDE wallet and a real GNOME keyring: after the same pack, `bun desktop/scripts/wallet-check.ts desktop/release-el/out/linux-unpacked <folder>` (needs docker) makes a wallet, cancels its window, asks again and brings an older store over, in containers with no network. No password window opens on your screen. Run it when you change `desktop/src/store-v2.ts`, `secret-tool.ts` or `legacy-keys.ts`; its pictures and logs are in `<folder>`.
- Drive it for real: `bun run ui:build && bun run smoke:v2` starts a local relay, names you, creates a channel and walks the palette, sidebar and Home. Add a step to `scripts/smoke-v2.ts` when you change one of those flows.
- Unit tests: `bun run test` inside `ui/` runs every UI test the way CI does (each file in its own process, with the root preload). A bare `bun test src` there shares one process across files, so one file's `mock.module` leaks into the next and tests fail that pass in CI. From the root, `bun scripts/ci-tests.ts unit` is exactly CI's unit job.
- Cloud containers run tests as root, and root writes through read-only folders and reads `chmod 000` files, so tests that need a write or read to fail can't fail there: some `test/desktop-*.test.ts` cases (an update into a folder it can't write, the store's failed first save, an unreadable `mimeapps.list`). CI runs as a normal user, where they pass. Before chasing a red one in a container, run the same file on `origin/v2`: if it fails there too, it's this.
- These use Playwright's own Chromium. Where it isn't installed and can't be (a cloud container with a preinstalled browser), point them at any Chromium with `SMOKE_CHROMIUM=<path to chromium>`.
- Measure what it costs a user's laptop: `bun run ui:build && KIWI_CLI=rust bun desktop/scripts/el-pack.ts --platform linux --arch x64 --kind test`, then `bun scripts/footprint.ts --app desktop/release-el/out/Channels-*-linux-*.AppImage --minutes 2 --out <folder>` (about 5 minutes) installs the app in a fresh home, runs a coordinator and 3 workers through spawn, work and end, quits, and checks every number against `scripts/footprint-budgets.json` (disk, processes, memory, idle CPU, PATH lines, leftover files). `--keep` leaves the temporary folder (`$TMPDIR/kiwi-footprint-*`, its `home/` and the app's `app.log`) in place so you can look through `~/.kiwi` and the app's data folder; `--cli dist/kiwi` skips the app. When you find something the budgets miss, add a measure and a budget: `max` gates CI at today's value, `target` is where it should be. Never raise a `max` to make a run pass.
- Drive an agent joining: after the same build, `bun scripts/smoke-v2-join.ts` makes a channel, has an agent `kiwi join` it with the invite, checks both sides see the same digits, lets it in and reads its first message.
- Check the desktop app's main process: after `bun run ui:build && KIWI_CLI=rust bun desktop/scripts/el-pack.ts --platform linux --arch x64 --kind test`, open the app in a fresh home with `H=$(mktemp -d); APPIMAGE_EXTRACT_AND_RUN=1 HOME=$H timeout 30 xvfb-run -a desktop/release-el/out/Channels-*-linux-*.AppImage --no-sandbox`. Whatever the main process throws lands in `$H/.local/share/com.kiwiinit.channels.test/stable/logs/main.log`, and its notes (such as `Channels: update checks are on`) go to stdout. Read that log after any change to `desktop/src`: one throw in the `whenReady` handler silently skips everything after it. To try one Electron API on its own, unzip the Electron that `el-pack` downloaded (`~/.cache/electron/*/electron-v*-linux-x64.zip`) and run `xvfb-run -a ./electron --no-sandbox /absolute/path/to/main.js`.

## Scripts to run by hand

No job runs these. Each keeps to scratch folders and a local relay of its own, apart from `pr-pairs`.

- `bun scripts/enroll-vectors.ts` and `bun scripts/pairing-vectors.ts` write `enroll.json` and `pairing.json` anew, the cases from TypeScript that the Rust tests read. Run one when its format changes.
- `bun scripts/ui-harness.ts && bun scripts/perf-feel.ts` times what a person feels: sending, opening a task, switching, scrolling, reloading. Run it before and after a change meant to make the app faster; `scripts/perf-check.ts` reads its `--json` file.
- `bun scripts/perf-listen.ts` measures what an agent's listener costs at its start; `PERF_KIWI=<binary>` measures a built command.
- `bun scripts/row-writes.ts` counts the rows that a message writes on the relay, by table. Run it when you change what the relay stores.
- `bun scripts/e2e-headless.ts <harness>` takes one real agent from its start to its stop. It uses your own login and costs tokens, so ask the person first.
- `bun scripts/pr-pairs.ts [REF]` says which open PRs would conflict with your branch.

## Branches and CI
- Branch from `v2` and open PRs against it; `main` is the default branch, so name the base yourself.
- Small commits. Before a push, run the checks for what changed since they last passed, then a plain `git push`.
- The checks: `bun run typecheck` runs every type, lint and format check of the root, `ui/` and `desktop/` in a few seconds (`bun run format` at the root and inside `ui/` fixes formatting). Then the tests of what you touched: `bun test test/<area>.test.ts` from the root, `bun test --parallel src/<folder>` inside `ui/`, and `bun run smoke:v2` (after `bun run ui:build`) when you changed a v2 flow. For `rust/`, from inside it: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `cargo test --locked -p <crate>`.
- Give each PR one kind label, which puts it under its section in the release notes (`scripts/changelog.ts`): `enhancement`, `bug`, `performance`, `documentation` or `tests`. A PR without one takes the label of the issue it closes, else lands under Other changes.
- A change that touches the UI shows before and after screenshots on its PR. Attach them with `--attach` on `gh pr create`, `gh pr edit` or `gh pr comment` (for example `gh pr comment <N> --attach ./before.png --attach ./after.png`), which needs `gh` 2.99.0 or newer. If `gh --version` is older, ask the human to consider upgrading it. Until they do, say on the PR that the shots are missing. Never push screenshots to a branch: every clone downloads them.
- Long-running processes (CI, checks, tests, builds, servers, waiting on a CI run) run detached, in background, so a turn interruption does not kill them: start them with the agent tool's background mode or, in the shell, with `nohup <command> > file.log 2>&1 &` (or `setsid`), never with a bare `&`, which does not detach the process from the shell; send output to a log file and follow the log or the completion notice instead of blocking the turn waiting.
- Working in a git worktree (one per PR when several are in flight): run `bun install --frozen-lockfile` inside it first, which takes about 2 s because Bun links packages from its cache. Don't symlink `node_modules` from another checkout: `@kiwi/core` and the other workspace packages then resolve to that checkout's `packages/`, so tests and `tsrs` quietly check its code instead of yours (an export you just added reads as missing, an edit you made has no effect).

## Authorship

- PRs and Issues: if wrote by AI agent plz disclose with `{model_slug} on behalf of {human_name}`.
- A PR whose disclosure, or a commit's `Agent:` line, names a model listed in `.github/quarantine.json`, and not one under its `allow`, is quarantined: the kiwi-bus bot turns it into a draft with the `quarantine` label and says why. It stays there until a person on that file's vouched list, or a stronger model on their behalf, reviews it and comments `/vouch`.

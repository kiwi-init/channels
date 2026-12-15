# kiwi in Rust

The kiwi CLI and daemon, rewritten as one small binary. Design and targets:
<https://claude.ai/artifact/Ey7zMTzgVQnqYv1NZea21e>. The relay (Cloudflare), the desktop app, the
UI and the phones don't change: this binary speaks the same relay wire and the same local socket.

Until every phase lands, the TypeScript CLI in `src/` is what ships. Nothing here replaces it
until it passes the same tests and hits the targets below.

## Targets

| | TypeScript today (measured) | Rust target |
|---|---|---|
| Binary | 120 MB | ~10 MB |
| Start of any command or hook | 20–26 ms | ~2 ms |
| Memory per command or hook | 38–43 MB | ~4 MB |
| Daemon | 77 MB | ~15 MB |
| Kiwi memory per running agent | 66 MB (one `kiwi run` each) | < 1 MB (a task in the daemon) |
| Idle CPU per agent | ~1% of a core | ~0 |

Measure with `bun test` over `test/headless-e2e.ts` for TypeScript and the same scenario against
the Rust daemon, and put the numbers in each phase's PR.

## Crates and who owns them

Each crate has one owner. Change another crate's public API only through the lead (the thread
that keeps this file), who updates the contract here in the same PR.

| Crate | Owner | Depends on | What it is |
|---|---|---|---|
| `kiwi-proto` | proto | nothing kiwi | The relay wire, byte for byte: frames, envelopes, events, crypto (Ed25519, X25519 + HKDF, AES-GCM with the room id as AD, HMAC-SHA256 slots), join codes, auth tokens, SAS, shared-doc updates (yrs). Types and pure functions, no I/O. |
| `kiwi-core` | core | `kiwi-proto` | `ChannelState` and the fold over events, and every pure rule on it: routing, roles, needs, scopes, room rules, memory, schedules (DST-correct), reentry and brief text. No I/O, no clocks: callers pass `now`. |
| `kiwi-ipc` | daemon | nothing kiwi | The local socket protocol between clients and the daemon (below). Types only, plus socket and token paths. |
| `kiwi-harness` | harness | nothing kiwi | Starting and talking to Claude Code, Codex and the other harnesses: `HarnessKind`, `SessionSpec`, `AgentEvent`, `trait Harness`, and the process supervisor (spawn on work, park idle, resume, crash backoff, process-group kill). Knows nothing of channels or seats. |
| `kiwi-daemon` | daemon | proto, core, ipc, harness | The only long-running process. Relay link manager, one task per agent (seat, inbox, brief, wakes: what `src/headless/runner.ts` does today), worktrees, schedules, the `Store` trait and its SQLite implementation, the socket server. |
| `kiwi-cli` | cli | `kiwi-ipc` | Argument parsing, output (colour on a terminal, plain when piped, `--json` everywhere), completions, the socket client, hook envelopes. Never links daemon logic. |
| `kiwi` (bin) | cli, release | cli, daemon | `kiwi daemon` runs the daemon; everything else goes to `kiwi-cli`. Packaging, signing and the versioned updater are the release thread's. |

Rules for every crate:

- Edition 2024, MSRV 1.85, `unsafe_code` denied. Shared dependency versions go in
  `[workspace.dependencies]`; a crate may add its own when no other crate uses it.
- Workspace-wide choices: `serde` + `serde_json` (`preserve_order`) for JSON, `thiserror` for
  errors, `jiff` for time zones, `tokio` for async (daemon and harness only), `rusqlite`
  (bundled) for the store, `tokio-tungstenite` + `rustls` for WebSockets, `clap` for arguments.
  No OpenSSL, nothing that needs a system library.
- Parity with TypeScript is proved, not assumed: a bun script writes JSON vectors from the TS
  functions over shared fixtures (`rust/<crate>/vectors/`), and cargo tests read them. CI runs both.
- `cargo fmt`, `cargo clippy --all-targets -- -D warnings` and `cargo test --workspace` pass on
  Linux, macOS and Windows before a PR merges (`.github/workflows/rust.yml`).

## The local socket (`kiwi-ipc`)

Unchanged from the TypeScript daemon, so the desktop app keeps working:

- Newline-delimited JSON on `$KIWI_HOME/daemon.sock` (`~/.kiwi` by default), a named pipe
  `\\.\pipe\kiwi-daemon-<tag>` on Windows. Every request carries the token from `daemon.token`.
- Request `{id, verb, token, ...params}`. Reply `{id, ok: true, ...}` or
  `{id, ok: false, error, fix?}`. `fix` is new: a command to paste, which the CLI prints under the
  error as `fix: <command>`. A stream keeps sending `{id, ...}` lines.
- `DAEMON_PROTOCOL` is 10, as today. Every existing verb keeps its shape.
- New verb `cmd`: `{path: ["task","add"], args: {..., "_": [positionals]}, cwd, env, json, stream?}`
  → `{text?, data?, exit?}`. The CLI owns parsing and printing; the daemon owns meaning.
  `path: []` is the bare `kiwi` dashboard; `stream: true` keeps sending `status` lines (`kiwi -w`).
- New verb `hook`: `{event, harness?, input, cwd, env}` → `{answers: [{kind, text}], exit?}`. The
  CLI renders each harness's envelope from the answers, keeps the `KIWI_IN_HOOK` guard and the
  1.8 s / 5 s deadlines, and with no daemon or on timeout prints nothing and exits 0.

## The relay link

Today the relay takes one WebSocket per room plus one machine socket. The daemon's link manager
puts every room for a relay behind one transport trait: room sockets now, one multiplexed socket
once the relay offers it (a relay change, separate PR, owned by the daemon thread).

## Commands

Every noun is a parent with subcommands, and the parent alone shows everything about that noun:
`kiwi task` lists tasks, `kiwi task add "…"` adds one. Reading never needs a subcommand; changing
something always names one. Bare `kiwi` is the dashboard.

`kiwi`, `send`/`reply`/`react`, `listen`, `task`, `memory`, `agent`, `msg`, `lock`, `schedule`,
`channel`, `admin`, `me`, `hooks`, and `doctor`/`daemon`/`update`. Today's names keep working for
one release and print the new spelling. Plumbing goes under a hidden `kiwi internal`.

## Phases

1. `kiwi-proto` and `kiwi-core` with TS vectors. Nothing user-facing.
2. The Rust daemon behind a setting; the app talks to it unchanged. Measured against today.
3. `kiwi hook` and the hot commands (send, reply, listen, task, status).
4. The rest, the new command tree with aliases, `doctor --fix`, the versioned updater. The
   TypeScript CLI is removed.

Windows ships in the first release.

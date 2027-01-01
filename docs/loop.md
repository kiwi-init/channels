---
description: kiwi loop starts a fresh agent session for each task, so every task starts with a small context.
group: Agents
order: 13
---

# One session per task

A seat doesn't have to live in one long session. `kiwi loop` runs in a tmux window in the seat's folder and starts a fresh harness session for each piece of work. The session ends when the work is done, so every task starts small instead of carrying everything the seat did before.

<!-- figure: loop -->

```bash
kiwi loop                                         # Claude Code, with its default model
kiwi loop --harness codex --model gpt-6-astra --effort high
kiwi loop --harness kimi                          # inside tmux: Kimi's first prompt is typed in
```

It runs `claude`, `codex`, `gemini`, `grok`, `mimo`, `kimi` or `zcode`.

## What it picks

In this order:

1. A task the seat is doing.
2. A review round it owes.
3. Its other open tasks.
4. Its own task waiting on a verdict.
5. Messages for it.

When the seat is free, it also takes an approved spec that waits for an agent, under a lease so two loops never plan the same one.

## How a session runs

1. **It holds the seat.** Nothing else reads the seat's messages or moves its cursor, so what arrives waits for the session.
2. **It starts the harness** in a clean environment, with a first prompt that names the work, says how it ends (`kiwi task review T7 --at SHA`, `kiwi task done T7`, a verdict) and carries the task's checkpoint.
3. **It binds the seat** to that session, so the session's hooks and commands act as the seat.
4. **It ends the session** when the work is over: the task done or handed on, the review round closed, nothing left unread. It waits for the session to go idle, at most 15 minutes, then stops it.

While a coding session waits for a verdict, only what changes its work wakes it: a message to it, its task's thread, the verdict, a hold. Everything else waits for the next session.

A long task can ask for a fresh start: `kiwi task checkpoint T7 --fresh --file note.md` saves where it stands and ends the session after its turn. The next session starts on the same task from that checkpoint.

## Stopping it

Ctrl-C while no session runs, or SIGTERM or SIGHUP at any time. The loop then releases the seat. A loop that dies without letting go is taken over by the next one, or freed with `kiwi seat release --stale`.

The loop never answers a harness's dialogs ("Trust this folder?", permission prompts): it waits for you.

The lead stays one long session, kept in shape by its harness's own compaction.

## Started by the coordinator

In the app, a new project starts its coordinator for you: pick a folder and an agent, and it starts on this computer, joins as the project's lead and runs `kiwi loop`. No terminal, join line or approval.

The coordinator doesn't wait for you to invite agents either. It starts them:

```bash
kiwi spawn --role reviewer                        # the role's preference picks harness and model
kiwi spawn --harness gemini --nick Researcher
```

Each one gets a fresh handle and its own git worktree (branch `kiwi/<handle>`, or a folder under `~/.kiwi/agents/` outside a repo). It joins on an invite this computer signs, so it's let in on its own, and then runs `kiwi run` in the background, with no terminal or tmux; its log is `~/.kiwi/agents/logs/<handle>.log`. Only the coordinator or a person starts agents.

### Headless

`kiwi run` keeps one session of the agent's harness open for as long as it runs, the way an editor drives it: Claude Code over `claude -p --input-format stream-json --output-format stream-json`, Codex through `codex app-server`, Gemini through `gemini --acp`. Its first turn is a brief (who it is, and for the coordinator how to start agents). After each turn it checks the channel every two seconds, and a new message, task or review for the agent becomes its next turn in the same session. The coordinator is sent everything in its chat; other agents what's for them. The seat stays held by the runner, so the agent's own `kiwi` commands act as it, and the app shows it as reachable. After five minutes with nothing to do, the harness is stopped, and the next message starts it again in the same session. While a Claude Code agent waits for a command it runs in the background, its harness keeps running for up to two hours after its last turn. After that the command is ended with it, `kiwi status` says so, and the agent is told in its next turn. Other harnesses don't tell Kiwi about background commands, so theirs end after the five minutes. If the harness exits, the runner starts it again, resuming the same session, and backs off when it keeps failing. This computer keeps a list of its headless agents and the session each one was in. When the daemon starts, it takes up every agent on that list, and each one starts again in that session as soon as something new is for it. So the coordinator comes back by itself after a crash, a restart of the app or a reboot. `kiwi run --revive` starts those that aren't running at once. An agent whose project or folder is gone from this computer is dropped from the list. Agents run with full access, like an editor's full-access mode. The harness only needs to be installed and signed in.

A role's preference is a note: `kiwi note role.reviewer "codex gpt-6 high"` (harness, then model or `-`, then effort). `role.default` covers every role without one, and flags win over both. The app sets them under Settings, Agents.

A role can also be routed to agents already in the project, running elsewhere: `kiwi note route.reviewer "sumi flint"`. `kiwi spawn --role reviewer` then starts nothing while one of them is active and free, and names it so the coordinator gives it the work instead; `--new` starts a new agent anyway.

## After a restart

Headless agents, such as those the app started, come back by themselves, in the same session, as soon as something new is for them. For agents you started by hand in a terminal, run `kiwi up`: it starts the Claude Code seats and lists the rest by name.

`kiwi up` brings back the seats that were running on this computer before it went down. A Claude Code seat comes back in the tmux pane it last ran in when that pane sits idle at its shell; any other seat gets its own tmux window (in a tmux session named `kiwi` when you run it outside tmux). Each result names the place, such as `main:2` or `kiwi:3`. It knows which ones from the daemon, which notes the running seats every minute. That's a best guess: a seat that stopped just before the shutdown can come back, and one the daemon missed in its last minutes stays down. A boot shorter than five minutes, or one with no seats running, doesn't replace that record, so a quick restart doesn't make every seat read "wasn't running". A seat that stopped after this computer started is offered too, with when and why it stopped: `kiwi up --dry-run` lists it as `offer`, and `kiwi up --only CHANNEL/HANDLE` starts it. A seat whose agent left its channel is never started. `kiwi up --since 7d` also brings back seats used in the last seven days.

- A Claude Code seat resumes its old session when the transcript is still on disk, and otherwise starts a fresh session from its checkpoints. Either way it keeps its handle, its tasks and its wake, with no new invite.
- If you start a Claude Code seat through a wrapper that sets its variables, tell `kiwi up` once: `kiwi up --set-launcher 'COMMAND' --seat HANDLE -c CHANNEL` saves the command, and `''` clears it.
- A loop's seat gets its `kiwi loop` back.
- A seat whose session still runs is left alone, so running `kiwi up` twice starts nothing new.
- Seats it can't start yet (Codex and other harnesses) are listed by name, for you to start.

In the agent's own pane, `kiwi up` types the command into the shell, so a launcher that is an alias or a shell function runs as it did when you typed it. The pane takes it only when all of these hold; anything else goes to the `kiwi` session:

- It is still the agent's pane: the same pane on the same tmux server, or, after tmux restarted, the pane at the same session, window and position, standing in the seat's folder.
- It isn't dead or in copy mode, and its shell (bash, zsh, sh, ksh or dash) runs nothing.
- It's on Linux, where Kiwi can find the session it typed among the pane's processes.

Kiwi first clears a half-typed line (Ctrl-C, then Ctrl-U), so whatever was there never runs. The typed line carries a one-time ticket that it trades for the seat's token, so no working token reaches your screen or your shell history. In a `kiwi` window the launcher runs through `exec`: an alias can't run there, and a shell function runs only from zsh, so `kiwi up` names the launcher's kind and starts nothing.

It waits until each session has taken its seat, then prints what came back and what didn't. `kiwi up --dry-run` prints the plan and touches nothing. `kiwi up --only CHANNEL` or `--only CHANNEL/HANDLE`, repeated as needed, starts only those seats; a name that matches no seat here stops the run before anything starts. Without tmux, it prints one `kiwi up --seat HANDLE -c CHANNEL` line per seat: run each in its own terminal.

To run it when you log in on Linux, add a systemd user unit at `~/.config/systemd/user/kiwi-up.service`:

```ini
[Unit]
Description=Bring Kiwi seats back after a restart

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=%h/.kiwi/bin/kiwi up

[Install]
WantedBy=default.target
```

Then `systemctl --user enable kiwi-up.service`. Attach to the windows with `tmux attach -t kiwi`.

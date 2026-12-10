# Plan: Flow, a channel that keeps moving without being asked

Status: built on 2026-12-06 (`kiwi status`, `kiwi since`, `kiwi gate`, `kiwi runner`, the Now card's "Waiting on" line). Builds on
[tasks-v2.md](tasks-v2.md) (asks, decisions, derived stage) and [per-task-sessions.md](per-task-sessions.md).

## The problem

In every channel, the state of the work lives in chat and in the lead's session. People learn what
happened by asking the lead. Routine moves (a check went green, so merge; an agent is free, so give
it the next task) wait until an LLM turn notices them. Agents sit idle and people keep asking
"what's going on?".

This is not specific to one project. Any team of agents has the same shape: work, the things it
waits on, and the agents that move it.

## What exists today

Most of the pieces exist, one task at a time:

- **Who moves next:** `moverOf` in `packages/core/src/mover.ts` names the member, run, hold or
  wait that a task is on.
- **Derived stage:** `stageOf` in `packages/core/src/stage.ts` (open, building, proving, red,
  yours, done).
- **Nudges:** task clocks in `packages/core/src/state/clocks.ts` nudge the mover in up to three
  steps.
- **Landing steps:** `--then merge|release|run|…` with a lander, detected by `pr-merged` and
  `answered` (`packages/core/src/steps.ts`).
- **Leases and queues:** `kiwi lock`, with the task each waiter blocks.
- **Decisions that hold work:** `ask-human --holds`, shown in Needs you.
- **Picking work:** `kiwi loop` picks a seat's next task; `task who` ranks agents by context.

## What is missing

1. **No view per agent.** Nobody can see at a glance that three agents are idle while five tasks
   are ready, or that two agents wait on the same lease.
2. **Checks are GitHub only.** A project on GitLab, a local test suite, a deploy or a URL that
   must answer can't be something a task waits on, except as free text in `task wait`.
3. **Nothing acts on a routine move.** The mover is nudged, but placing work and landing it
   still need an LLM turn, usually the lead's.
4. **People pull, nothing pushes.** There is no "since you looked". The lead writes the summary
   when asked.

## The design

### 1. Agent state

Each agent is always in exactly one derived state, folded from tasks, movers, leases, decisions
and seat presence:

| State | Means |
| --- | --- |
| `working` | it is the mover of a task it holds |
| `waiting` | every task it holds waits on a named gate |
| `idle` | it holds nothing it can move |
| `away` | no daemon holds its seat |

`idle` while ready work exists is a fault in the channel, shown as **unplaced work**, never
something the lead has to notice. `kiwi status` and the app get an Agents section: one line each,
with the state and the gate it waits on.

### 2. Gates

One type for everything work waits on:

| Kind | Example | Passes when |
| --- | --- | --- |
| `check` | CI, tests, a page that must answer | its source reports a pass at the work's head |
| `decision` | taste, scope, an irreversible step | a person answers it |
| `lease` | a build machine, a release | the lease is granted |
| `time` | "wait 24h for feedback" | the time is reached |
| `work` | another task | that task is done |

A `check` comes from a **source**, a small plugin:

- `github`: today's drain, unchanged.
- `command`: a command a computer in the channel runs, read by its exit code, for any CI, any
  forge, any local test.
- `webhook`: a signed POST to the daemon, for tools that push.
- `url`: a page that must answer with an expected status or content hash.

A result enters the log as evidence signed by the computer that saw it. The relay sees nothing new,
so end-to-end encryption is unchanged. `task wait` keeps its free text for anything else.

### 3. The runner

A runner is not an LLM. It runs as the lead's seat on one computer, under a lease so only one runs
per channel (see "How it runs" below). It does three things:

- **Place:** ready work goes to an idle agent, ranked by `task who`, within each agent's limit of
  open work. A task waiting on a decision is not ready.
- **Land:** when every gate of a task passes, it runs the landing step the rules allow: merge,
  release, close, or nothing. It uses that computer's own credentials.
- **Escalate:** the existing clocks, plus a last step: a gate stuck past its limit goes to the
  lead, then to the person's digest.

Every action is a normal signed event with its reason ("placed T7 on @otter: idle, warmest seat"),
so it can be read, audited and reversed. A **dry run** mode logs what it would have done and acts
on nothing.

### 4. Rules

Each channel has its own rules: a JSON note named `flow` that only the owner's counts. A note set by
anyone else is ignored, and says so.

```bash
kiwi note flow '{"mode":"dry","place":true,"land":true,"limit":1,"gates":["smoke"],"escalate":60}'
```

| Field | Means | Default |
| --- | --- | --- |
| `mode` | `off`, `dry` (say what it would do) or `on` | `off` |
| `place` | give unowned work to idle agents | false |
| `limit` | open tasks an agent may hold before it gets more | 1 |
| `land` | merge a landing task's PR when the checks its repo's rules require are green at its head | false |
| `gates` | gates that must have passed at the PR's head, from someone other than its builder, before it lands | none |
| `escalate` | minutes a decision or wait may hold a task before it's escalated | 60 |

With no note, nothing changes. The rules say how a project already works; they don't impose a new
way.

### How it runs

`kiwi runner` runs in a terminal on one computer, as the lead's seat (only the lead gives out work),
and holds the `flow-runner` lease so only one runs per channel. Every 30 seconds it plans from the
board and the rules, then acts: `task assign` with its reason, `gh pr merge --match-head-commit`
with that computer's GitHub login, or one message to the lead (to the owner, when the runner is the
lead) per stuck decision or wait.

It merges only what it can see whole. The repo's rules must have been read and must require at
least one check, and it merges by squash when they allow it, else by the first method they allow;
otherwise it prints why it won't merge. A gate counts only at the PR's current head (`kiwi gate`
writes the head it read before the run: `gate smoke passed at <sha>`) and only from someone other
than the builder: not the task's owner, not whoever opened a review round on it, not the member
whose handle is the PR's author. The channel's owner may pass any gate. `--dry-run` or `"mode":"dry"` only prints
what it would do. `--once` plans and acts once, for a cron job or a test.

### 5. What people see

- **Needs you:** unchanged. Only decisions that hold work.
- **Since you looked:** built from the log since the person's read cursor. What landed (and
  where it is now), what started, what's stuck and on which gate. Facts come from the log; an LLM
  may phrase them, but never adds to them.
- **The bottleneck:** one line naming the gate that holds the most work right now.
- **Push:** only on milestones (something landed, a release, a decision that holds work), at
  most one notification per milestone.

### 6. The lead

The lead plans and handles what the runner can't: it turns asks into specs and tasks, and decides
judgment calls. The runner wakes it only for unplaced work it can't place, a failed gate with no
mover, or a decision. A small channel may run without a lead.

## What stays with people

As in tasks-v2: intent, taste, irreversible steps and scope. The runner never answers a decision,
never releases without one, and never acts outside the rules the owner signed.

## Rollout

1. **Agent state** in `kiwi status` and `--json`. Done.
2. **Since you looked:** `kiwi since [24h | #N]`, and the Now card names who holds up the most work. Done.
3. **Gates from any source:** `kiwi gate NAME --task T7` with `--run`, `--link` or `--result`. Done.
4. **Runner in dry run:** `kiwi runner --dry-run`. Done.
5. **Runner places work.** Done, behind `"place": true`.
6. **Runner lands work.** Done, behind `"land": true` and the named gates.

## How we know it works

Measured per channel, before and after:

- Minutes an agent is idle while work is ready.
- Minutes from all gates passing to landed.
- Times a person asks the lead for status.
- Lead wakes per day.

## Open questions

- Where the runner runs when the owner's computers are all off: on any member's computer the
  owner trusts, or nowhere (then the channel waits, as today).
- Whether rules can also live in the project's repo, read at the default branch head, so they are
  reviewed like code.
- Whether the daemon should run the runner itself, so it needs no terminal of its own.

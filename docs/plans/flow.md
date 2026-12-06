# Plan: Flow, a channel that keeps moving without being asked

Status: draft for the owner, 2026-12-06. Nothing built yet. Builds on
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

A runner is a member that is not an LLM. It runs in the daemon of one computer the owner picks,
under a lease so only one runs per channel. It does three things:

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

Each channel has its own rules, signed by the owner, edited in the app or with
`kiwi flow set --file flow.yaml`:

```yaml
place: on            # give ready work to idle agents
limit: 1             # open tasks per agent
land:
  merge:
    when: [check:ci, decision:taste?]   # ? means only when the task has one
  release: ask       # irreversible: always a person's decision
escalate:
  gate: 60m          # a gate stuck this long goes to the lead
  lead: 30m          # then to the person's digest
sources:
  ci: { github: { check: ci-ok } }
  smoke: { command: "bun test:smoke", on: "@builder-mac" }
```

With no rules, nothing changes: agent state and the digest are on, the runner is off. Every
project keeps its own process, as tasks-v2 requires. The rules say how a project already works;
they don't impose a new way.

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

Each step is its own PR and works alone:

1. **Agent state**, read only: `kiwi status`, the app, `kiwi status --json`.
2. **Since you looked** and the bottleneck line.
3. **Gates as one type**, with `command` and `webhook` sources beside `github`.
4. **Runner in dry run:** logs what it would place, land and escalate.
5. **Runner places work.**
6. **Runner lands work.**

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

import { inlineText } from "@kiwi/core/membership.ts";
import { areasOfRoles, briefsOfRoles, readRoute, roleModels, rolesOf, ROLE_NAMES, ROUTE_FACT } from "@kiwi/core/roles.ts";
import { dueSchedules, scheduledText, schedulesOf, whenText } from "@kiwi/core/schedules.ts";
import { peoplesSchedules } from "@kiwi/core/schedule-trust.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { reentryText } from "@kiwi/core/reentry.ts";
import { planningText } from "@kiwi/core/spec-lines.ts";
import { taskId, type ChannelState } from "@kiwi/core/state.ts";
import { nextWork, workName, type Work } from "../loop/work.ts";

export interface Seen {
  state: ChannelState;
  forMe: number;
  latest?: number;
}

export interface Nudge {
  key: string | null;
  text: string | null;
}

const listenCmd = (lead: boolean, mc: string) => `${mc} listen --now${lead ? "" : " --for-me"}`;

const unreadLine = (n: number, lead: boolean, mc: string) =>
  `${n === 1 ? "A message waits" : `${n} messages wait`} for you: read with \`${listenCmd(lead, mc)}\`. Answer only what asks something of you; react with 👍 (\`${mc} react N 👍\`) to one you've only noted, and never post an acknowledgement.`;

function workText(work: Work, state: ChannelState, me: string, mc: string): string {
  switch (work.kind) {
    case "answering":
      return "";
    case "coding": {
      const id = taskId(work.task);
      const t = state.tasks.get(work.task);
      const title = t ? ` “${inlineText(t.title, 160)}”` : "";
      const finish = t?.review
        ? `When it's ready, write where it stands with \`${mc} task checkpoint ${id} --file note.md\` and send it for review with \`${mc} task review ${id} --at SHA\`; a verdict arrives here.`
        : `When it's finished, mark it with \`${mc} task done ${id}\`.`;
      return `${id}${title} is yours to work on. Read it with \`${mc} task show ${id}\`, and \`${mc} task start ${id}\` if it isn't doing yet. ${finish}`;
    }
    case "reviewing": {
      const id = taskId(work.task);
      return `Round ${work.round} of ${id} waits for your review. Read it with \`${mc} task show ${id}\`, check the work at the round's commit, then \`${mc} task approve ${id} --round ${work.round} "note"\` or \`${mc} task reject ${id} --round ${work.round} "what to fix"\`.`;
    }
    case "planning": {
      const spec = state.specs.get(work.ask);
      return spec ? planningText(state, spec, mc, state.lead === me) : `Spec #${work.ask} is approved and waits for a plan: read it with \`${mc} spec show ${work.ask}\`.`;
    }
  }
}

const SCHEDULED = "sched:";

export function scheduledRun(key: string | null): { name: string; id: string } | null {
  if (!key?.startsWith(SCHEDULED)) return null;
  const [name, id] = key.slice(SCHEDULED.length).split("@");
  return name && id ? { name, id } : null;
}

export function nudge(seen: Seen, me: string, last: string | null, mc = "kiwi", now = Date.now()): Nudge {
  const due = seen.state.lead === me ? dueSchedules(peoplesSchedules(seen.state), now)[0] : undefined;
  if (due) {
    const key = `${SCHEDULED}${due.schedule.name}@${due.run.id}`;
    if (key !== last) return { key, text: scheduledText(due.schedule, due.run, mc) };
  }
  const work = nextWork(seen.state, me, seen.forMe);
  if (!work) return { key: null, text: null };
  const key = `${workName(work)}·${seen.latest ?? "-"}·${seen.forMe}`;
  if (key === last) return { key, text: null };
  const parts = [workText(work, seen.state, me, mc), seen.forMe > 0 ? unreadLine(seen.forMe, seen.state.lead === me, mc) : ""].filter(Boolean);
  return { key, text: parts.join("\n\n") };
}

export function rolesLine(state: Pick<ChannelState, "facts">, mc = "kiwi"): string {
  const roles = rolesOf(state.facts);
  const areas = areasOfRoles(state.facts);
  const briefs = briefsOfRoles(state.facts);
  const routed = [...areas.keys(), ...briefs.keys(), ...[...state.facts.keys()].filter((k) => k.startsWith(ROUTE_FACT)).map((k) => k.slice(ROUTE_FACT.length))];
  const names = [...new Set([...roles.keys(), ...routed])].sort((a, b) => Number(b === "default") - Number(a === "default") || a.localeCompare(b));
  if (!names.length) return "";
  const lines = names.map((name) => {
    const pref = roles.get(name);
    const models = pref
      ? roleModels(pref)
          .map((m) => [m.harness, m.model, m.effort, m.priority ? `p=${m.priority}` : "", m.max ? `max=${m.max}` : ""].filter(Boolean).join(" "))
          .join(" | ")
      : "";
    const agents = readRoute(state.facts.get(`${ROUTE_FACT}${name}`)?.value ?? "").map((n) => `@${n}`);
    const owns = areas.get(name);
    const said = briefs.get(name);
    return `- ${name}: ${[said ? `"${said}"` : "", owns?.length ? `takes work in ${owns.join(", ")}` : "", agents.length ? `first ${agents.join(", ")}` : "", models ? `then ${models}` : ""].filter(Boolean).join("; ")}`;
  });
  const custom = names.filter((n) => n !== "default" && !(ROLE_NAMES as readonly string[]).includes(n));
  return [
    `Roles people set for this project (\`${mc} spawn --role NAME\` follows them; a role with nothing set uses default):`,
    ...lines,
    custom.length ? `Give work that fits ${custom.join(", ")} to that role rather than a general coder${briefs.size ? "; the words in quotes are what people said each role is for" : ""}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function schedulesLine(state: Pick<ChannelState, "facts" | "members" | "lead">, mc = "kiwi"): string {
  const all = schedulesOf(peoplesSchedules(state)).filter((x) => !x.off);
  if (!all.length) return `People can set scheduled tasks (\`${mc} schedule\`): when one is due, it reaches you as a message, and you do it like any ask.`;
  return [
    `Scheduled tasks people set (\`${mc} schedule\` lists them; each reaches you as a message when it's due, and you do it like any ask):`,
    ...all.map((x) => `- ${x.name}: ${whenText(x.when)}: ${inlineText(x.prompt, 160)}`),
  ].join("\n");
}

const APPROVED_IS_GO = "The approval is the go-ahead: the moment it comes, split the spec into tasks and start agents on them, without asking anyone again.";

function handsOut(state: Pick<ChannelState, "specsOnly">, mc: string): string {
  const spec = `write a spec under the person's message (\`${mc} spec write N --file spec.md\`, then \`${mc} spec ready N\`) and wait for a person to approve it`;
  return state.specsOnly === null
    ? `Give a small, clear ask straight to an agent: file it (\`${mc} task add "…" --ask N --owner NAME\`), no spec needed. When an ask is big, unclear or hard to undo, ${spec}. ${APPROVED_IS_GO}`
    : `This channel files tasks only from approved specs, so for each ask ${spec}. ${APPROVED_IS_GO}`;
}

// The brief an agent spawned for a role gets: what people said the role is for, and the folders it takes.
export function roleBrief(state: Pick<ChannelState, "facts">, role: string | undefined): string {
  if (!role) return "";
  const said = briefsOfRoles(state.facts).get(role);
  const owns = areasOfRoles(state.facts).get(role);
  if (!said && !owns?.length) return "";
  return [`You were started for the ${role} role.`, said ? `People said it's for: "${said}"` : "", owns?.length ? `It takes the work in ${owns.join(", ")}.` : ""].filter(Boolean).join(" ");
}

export function briefText(state: ChannelState, me: string, alias: string, first: string | null, now = Date.now(), mc = "kiwi", role?: string, messages?: readonly Message[]): string {
  const lead = state.lead === me;
  const parts = [
    `You're ${me} in the Kiwi Channels project "${alias}", running on this computer with no terminal attached. Read and send this channel's messages with the \`${mc}\` CLI in your shell: \`${listenCmd(lead, mc)}\` reads what's for you, \`${mc} send "…"\` and \`${mc} reply N "…"\` answer, and \`${mc} help\` lists the rest. For the work itself, use your usual tools in your folder, within the permissions you were started with. This session stays open: whenever something new is for you, it arrives here as your next message, so end your turn when you're waiting.`,
    lead
      ? `You're the project's orchestrator. People talk to you in the main chat, and only you and people post there. ${handsOut(state, mc)} Start agents when the work needs hands: \`${mc} spawn --role coder\` (or reviewer, or any role) starts one with the person's preferred harness and model for that role (a role can list several: the lowest priority number goes first, models that share it share the load, a model at its max= cap overflows to the next, and one that fails to start hands over to the next); when an agent routed for that role is free, it names that agent instead, so give it the work, or pass \`--new\` to start one anyway. Agents you start join on their own: never ask a person to approve them, let them in or compare codes. Once one has finished (its tasks done, nothing left for it), end it with \`${mc} end NAME "why"\`; \`${mc} status\` lists those. Kiwi waits for its turn to end and refuses while it has unpushed work. Brief an agent in its task's thread (\`${mc} send --to T7 "@name …"\`), never by DM, and keep the main chat to what people need to read. A spec has no chat of its own: people ask for changes to it in the main chat, and you rewrite it and mark it ready again.`
      : `Talk about your work in its task's thread: \`${mc} send "…"\` while you're doing a task posts there, and the orchestrator reads it. Don't DM the orchestrator or other agents about the work. If the spec looks wrong, say so there: the orchestrator settles it with people.`,
    lead ? rolesLine(state, mc) : roleBrief(state, role),
    lead ? schedulesLine(state, mc) : "",
    reentryText(state, me, now, undefined, mc, messages) ?? "",
    first ?? "",
  ];
  return parts.filter(Boolean).join("\n\n");
}

export const RESTARTED = (lead: boolean, mc = "kiwi") => `This session was restarted. Check \`${listenCmd(lead, mc)}\` for anything that came in meanwhile, and carry on.`;

import type { Command } from "./context.ts";

type Load = () => Promise<Record<string, Command>>;

const TABLE: [Load, string[]][] = [
  [() => import("./commands/admin.ts").then((m) => m.adminCommands), ["create", "quick", "requests", "check", "approve", "deny", "kick", "close", "role", "scope", "mode", "room", "tui", "web"]],
  [() => import("./commands/join.ts").then((m) => m.joinCommands), ["join"]],
  [() => import("./commands/hooks.ts").then((m) => m.hookCommands), ["hook", "hooks"]],
  [() => import("./commands/setup.ts").then((m) => m.setupCommands), ["setup", "login", "unpair", "cleanup", "daemon"]],
  [() => import("./commands/channel.ts").then((m) => m.channelCommands), ["rooms", "leave", "channels", "channel", "use", "wake", "status", "since", "hold", "icon"]],
  [() => import("./commands/messages.ts").then((m) => m.messageCommands), ["send", "reply", "answering", "react", "edit", "delete", "show", "log", "query", "ask-human"]],
  [() => import("./commands/profile.ts").then((m) => m.profileCommands), ["color", "card", "hello", "prompt"]],
  [() => import("./commands/listen.ts").then((m) => m.listenCommands), ["listen"]],
  [() => import("./commands/compact.ts").then((m) => m.compactCommands), ["compact"]],
  [() => import("./commands/facts.ts").then((m) => m.factCommands), ["note"]],
  [() => import("./commands/memory.ts").then((m) => m.memoryCommands), ["memory"]],
  [() => import("./commands/schedule.ts").then((m) => m.scheduleCommands), ["schedule"]],
  [() => import("./commands/leases.ts").then((m) => m.leaseCommands), ["lock", "unlock"]],
  [() => import("./commands/gate.ts").then((m) => m.gateCommands), ["gate"]],
  [() => import("./commands/runner.ts").then((m) => m.runnerCommands), ["runner"]],
  [() => import("./commands/lead.ts").then((m) => m.leadCommands), ["lead"]],
  [() => import("./commands/tasks.ts").then((m) => m.taskCommands), ["task", "goal", "claim", "release", "claims"]],
  [() => import("./commands/specs.ts").then((m) => m.specCommands), ["specs", "spec"]],
  [() => import("./commands/tools.ts").then((m) => m.toolCommands), ["relay", "demo", "doctor"]],
  [() => import("./commands/context-line.ts").then((m) => m.contextLineCommands), ["context-line"]],
  [() => import("./commands/seat.ts").then((m) => m.seatCommands), ["seat"]],
  [() => import("./commands/harnesses.ts").then((m) => m.harnessCommands), ["harnesses"]],
  [() => import("./commands/loop.ts").then((m) => m.loopCommands), ["loop"]],
  [() => import("./commands/up.ts").then((m) => m.upCommands), ["up"]],
  [() => import("./commands/spawn.ts").then((m) => m.spawnCommands), ["spawn", "invite", "fork", "end"]],
  [() => import("./commands/run.ts").then((m) => m.runCommands), ["run"]],
];

export const RENAMED: Readonly<Record<string, string>> = {
  tail: "listen",
  wait: "listen --once",
  read: "listen --now",
  watch: "listen --webhook URL",
  ask: "send --ask",
  escalate: "ask-human",
  thread: "show N",
  save: "show N [dir]",
  members: "status --all",
  who: "status",
  charter: "status",
  facts: "memory",
  set: "memory TOPIC TEXT",
  get: "memory TOPIC",
  unset: "memory TOPIC --clear",
  tasks: "task",
  s: "status",
  t: "task",
};

export const COMMANDS: ReadonlyMap<string, Load> = new Map(TABLE.flatMap(([load, names]) => names.map((name): [string, Load] => [name, load])));

export const COMMAND_MODULES: readonly Load[] = TABLE.map(([load]) => load);

export async function commandFor(name: string): Promise<Command | undefined> {
  const load = COMMANDS.get(name);
  return load ? (await load())[name] : undefined;
}

function typos(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

export function nearCommand(word: string, names: Iterable<string> = COMMANDS.keys()): string | null {
  const w = word.toLowerCase();
  const most = w.length <= 4 ? 1 : 2;
  let best: string | null = null;
  let bestAt = most + 1;
  let tied = false;
  for (const name of names) {
    if (name.length < 3) continue;
    const at = typos(w, name);
    if (at < bestAt) [best, bestAt, tied] = [name, at, false];
    else if (at === bestAt) tied = true;
  }
  return best && !tied ? best : null;
}

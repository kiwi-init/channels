import type { DaemonStatus } from "../bridge.ts";
import { adoptDaemon, installCli } from "../bundled-daemon.ts";
import type { Serves } from "../calls.ts";
import { daemonDoing, daemonSession, daemonState, type HelloResult } from "../daemon-client.ts";
import type { DeviceHost } from "../devices.ts";
import { readDoctorFindings } from "../doctor-view.ts";
import { oldPrivateArgs, readOldPrivate, readOldPrivateGone } from "../old-private.ts";
import { osName } from "./devices.ts";
import { runKiwi } from "./kiwi.ts";
import { asker, otherMachine } from "./machines.ts";
import { doingOnLine, sessionOnLine } from "../machine-line.ts";
import { leadReach, leadSend, leadTurns, leadWithdraw } from "../lead-turns.ts";
import { sessionAsk } from "@kiwi/core/agent-session.ts";
import { turnAsk, turnSend, type TurnAsk } from "@kiwi/core/lead-turns.ts";
import { readStarted, readStopped, readSwitched, spawnArgs, stopArgs, switchArgs } from "@kiwi/core/agent-start.ts";
import { launcherArgs, onlyArgs, readLauncherSet, readUpChoices, readUpOutcomes, readUpPicks, readUpReports, reportIds } from "@kiwi/core/up-outcome.ts";

const BRING_BACK_MS = 10 * 60_000;
const PLAN_MS = 60_000;
const REPORTS_MS = 15_000;
const COMPACT_MS = 120_000;
const START_MS = 60_000;
const STOP_MS = 30_000;

const running = (hello: HelloResult): DaemonStatus => ({
  kind: "running",
  running: true,
  version: hello.version,
  machinePk: hello.machine.pk,
  pairedPerson: hello.paired ? { pk: hello.paired.person, name: hello.paired.name } : null,
  ...(hello.listNotes ? { listNotes: hello.listNotes } : {}),
});

function whoIn(given: unknown): TurnAsk {
  const ask = turnAsk(given);
  if (!ask) throw new Error("name the project and its orchestrator");
  return ask;
}

export function daemonCalls(
  devices: DeviceHost,
): Serves<
  | "daemonStatus"
  | "daemonAdopt"
  | "installCli"
  | "doctor"
  | "oldPrivate"
  | "deleteOldPrivate"
  | "bringBack"
  | "upPlan"
  | "upChoices"
  | "bringBackOnly"
  | "upReports"
  | "setLauncher"
  | "startAgent"
  | "stopAgent"
  | "switchAgent"
  | "agentSession"
  | "agentsDoing"
  | "leadReach"
  | "leadSend"
  | "leadWithdraw"
  | "leadTurns"
> {
  return {
    daemonStatus: async (): Promise<DaemonStatus> => {
      const state = await daemonState();
      switch (state.kind) {
        case "stopped":
          return { kind: "stopped", running: false };
        case "slow":
          return { kind: "slow", running: true };
        case "running":
          return running(state.hello);
        default: {
          const never: never = state;
          throw new Error(`unknown daemon state ${JSON.stringify(never)}`);
        }
      }
    },
    daemonAdopt: () => adoptDaemon((m) => devices.addComputer({ ...m, os: osName() })),
    installCli: () => installCli(),
    doctor: async () => readDoctorFindings((await runKiwi(["doctor", "--json"])).stdout),
    oldPrivate: async () => readOldPrivate((await runKiwi(["doctor", "--old-private", "--json"])).stdout),
    deleteOldPrivate: async (mark) => {
      const argv = oldPrivateArgs(mark);
      if (!argv) throw new Error("look at the old private messages before deleting them");
      return readOldPrivateGone((await runKiwi(argv, COMPACT_MS)).stdout);
    },
    bringBack: async () => readUpOutcomes((await runKiwi(["up", "--json"], BRING_BACK_MS)).stdout),
    upPlan: async () => readUpOutcomes((await runKiwi(["up", "--dry-run", "--json"], PLAN_MS)).stdout),
    upChoices: async () => readUpChoices((await runKiwi(["up", "--dry-run", "--json"], PLAN_MS)).stdout),
    bringBackOnly: async (given) => {
      const picks = readUpPicks(given);
      if (!picks) throw new Error("pick at least one seat to bring back");
      return readUpOutcomes((await runKiwi(["up", "--json", ...onlyArgs(picks)], BRING_BACK_MS)).stdout);
    },
    upReports: async (given) => {
      const ids = reportIds(given);
      if (!ids) throw new Error("ask for one report or more");
      return readUpReports((await runKiwi(["up", "--reports", ids.join(","), "--json"], REPORTS_MS)).stdout);
    },
    setLauncher: async (seat, words) => {
      const picked = readUpPicks([seat])?.[0];
      const argv = picked && typeof words === "string" ? launcherArgs(picked, words) : null;
      if (!argv) throw new Error("name one seat and the launcher's words");
      const ran = await runKiwi(argv, REPORTS_MS);
      return readLauncherSet(ran.stdout, ran.stderr);
    },
    startAgent: async (given) => {
      const argv = spawnArgs(given);
      if (!argv) throw new Error("starting an agent needs its project, handle, folder, invite and harness");
      const ran = await runKiwi(argv, START_MS);
      const started = readStarted(ran.stdout);
      if (!started) throw new Error(ran.stderr.trim().replace(/^kiwi: /, "") || "the agent didn't start");
      return started;
    },
    stopAgent: async (given) => {
      const argv = stopArgs(given);
      if (!argv) throw new Error("stopping an agent needs its project and handle");
      const ran = await runKiwi(argv, STOP_MS);
      const stopped = readStopped(ran.stdout);
      if (!stopped) throw new Error(ran.stderr.trim().replace(/^kiwi: /, "") || "the agent didn't stop");
      return stopped;
    },
    switchAgent: async (given) => {
      const argv = switchArgs(given);
      if (!argv) throw new Error("switching an agent needs its project, handle and harness");
      const ran = await runKiwi(argv, START_MS);
      const switched = readSwitched(ran.stdout);
      if (!switched) throw new Error(ran.stderr.trim().replace(/^kiwi: /, "") || "the agent didn't switch");
      return switched;
    },
    agentSession: async (given) => {
      const ask = sessionAsk(given);
      if (!ask) throw new Error("a session needs its project and agent");
      const { on, ...here } = ask;
      const there = otherMachine(on);
      return there ? sessionOnLine(asker(), there, here) : daemonSession(here);
    },
    agentsDoing: async (room, on) => {
      if (typeof room !== "string" || !room) throw new Error("name the project");
      const others = [...new Set(Array.isArray(on) ? on : [])].flatMap((pk) => otherMachine(pk) ?? []);
      if (!others.length) return daemonDoing(room);
      const [here, ...there] = await Promise.all([
        daemonDoing(room).catch(() => {
          // No daemon here: the other computers still say what theirs do.
          return [];
        }),
        ...others.map((m) => doingOnLine(asker(), m, room)),
      ]);
      const known = new Set(here.map((d) => d.agent));
      return [...here, ...there.flat().filter((d) => !known.has(d.agent))];
    },
    leadReach: async (given) => leadReach(whoIn(given)),
    leadSend: async (given) => {
      const send = turnSend(given);
      if (!send) throw new Error("a message needs its project, orchestrator, ID and words");
      return leadSend(send);
    },
    leadWithdraw: async (given, payload) => {
      if (typeof payload?.id !== "string" || !payload.id) throw new Error("name the message to take back");
      return leadWithdraw(whoIn(given), payload);
    },
    leadTurns: async (given, seen) => leadTurns(whoIn(given), typeof seen === "string" ? seen : undefined),
  };
}

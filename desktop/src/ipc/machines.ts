import type { ComputerSettings } from "@kiwi/core/computer-settings.ts";
import type { HarnessRow } from "@kiwi/core/harnesses.ts";
import { readAgentStart, stopArgs, type AgentStop } from "@kiwi/core/agent-start.ts";
import { isRemoteFolder, readRemoteHere, type RemoteHere } from "@kiwi/core/remote-start.ts";
import type { ComputerView, FromMachine, MachineView } from "../bridge.ts";
import type { Serves } from "../calls.ts";
import { daemonAsk, daemonHarnesses, daemonState, type DaemonState } from "../daemon-client.ts";
import { foldersOn, machineOnline, placesOn, settingsOn, startAgentOn, stopAgentOn, type Asker } from "../remote.ts";
import { personSigner, store } from "../store.ts";

const MACHINE_PK = /^[A-Za-z0-9_-]{20,128}$/;

export const asker = (): Asker => ({ ...personSigner(), relay: store.relayUrl });

function paired(machinePk: unknown): ComputerView | null {
  if (typeof machinePk !== "string" || !MACHINE_PK.test(machinePk)) return null;
  return store.computers.find((c) => c.machinePk === machinePk && !c.own) ?? null;
}

function ownOnline(here: DaemonState): boolean | null {
  switch (here.kind) {
    case "running":
      return true;
    case "slow":
      return null;
    case "stopped":
      return false;
    default: {
      const never: never = here;
      throw new Error(`unknown daemon state ${JSON.stringify(never)}`);
    }
  }
}

async function machines(): Promise<MachineView[]> {
  const here = await daemonState();
  return Promise.all(
    store.computers.map(async (c): Promise<MachineView> => ({
      machinePk: c.machinePk,
      label: c.label,
      os: c.os,
      own: !!c.own,
      online: c.own ? ownOnline(here) : await machineOnline(asker(), c.machinePk),
    })),
  );
}

export function otherMachine(machinePk: unknown): { pk: string; xpk: string } | null {
  const c = paired(machinePk);
  return c ? { pk: c.machinePk, xpk: c.machineXpk } : null;
}

const NOT_YOURS = { ok: false, detail: "that isn't one of your computers" } as const;
const HERE_MS = 10_000;

async function there<T>(machinePk: unknown, ask: (machine: { pk: string; xpk: string }) => Promise<FromMachine<T>>): Promise<FromMachine<T>> {
  const m = otherMachine(machinePk);
  return m ? ask(m) : NOT_YOURS;
}

async function remoteHere(on: unknown): Promise<RemoteHere> {
  const said = readRemoteHere(await daemonAsk("remote", typeof on === "boolean" ? { on } : {}, HERE_MS));
  if (!said) throw new Error("update kiwi on this computer to let your other computers start agents here");
  return said;
}

export function machineCalls(): Serves<"harnesses" | "machines" | "settingsOn" | "remoteHere" | "placesOn" | "foldersOn" | "startAgentOn" | "stopAgentOn"> {
  return {
    harnesses: (): Promise<HarnessRow[]> => daemonHarnesses(),
    machines: (): Promise<MachineView[]> => machines(),
    settingsOn: (machinePk: unknown): Promise<FromMachine<ComputerSettings>> => there(machinePk, (m) => settingsOn(asker(), m)),
    remoteHere: (on: unknown) => remoteHere(on),
    placesOn: (machinePk: unknown) => there(machinePk, (m) => placesOn(asker(), m)),
    foldersOn: (machinePk: unknown, folder: unknown) => there(machinePk, async (m) => (isRemoteFolder(folder) ? foldersOn(asker(), m, folder) : { ok: false, why: "folder", detail: "name a folder" })),
    startAgentOn: (machinePk: unknown, given: unknown) =>
      there(machinePk, async (m) => {
        const start = readAgentStart(given);
        return start ? startAgentOn(asker(), m, start) : { ok: false, why: "bad-args", detail: "starting an agent needs its project, handle, folder, invite and harness" };
      }),
    stopAgentOn: (machinePk: unknown, given: unknown) =>
      there(machinePk, async (m) => (stopArgs(given) ? stopAgentOn(asker(), m, given as AgentStop) : { ok: false, why: "bad-args", detail: "stopping an agent needs its project and handle" })),
  };
}

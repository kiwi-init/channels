import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer } from "../desktop/src/bridge-answer.ts";
import type { Call, CallArgs } from "../desktop/src/calls.ts";
import { daemonSocketPath } from "../desktop/src/daemon-client.ts";
import { useHost } from "../desktop/src/host.ts";
import { handlers } from "../desktop/src/ipc/handlers.ts";
import { openStore, store } from "../desktop/src/store.ts";
import { fakeHost } from "./fake-host.ts";

const shell = fakeHost();
useHost(shell.host);
openStore({ where: () => "memory", load: () => ({ ok: true, file: null, resave: false }), save: () => {} });
const table = handlers(shell.host);

type Takes = { [K in Call]: CallArgs<K> extends [] ? never : K }[Call];
type Meets = { refused: string } | { answers: unknown };

const CODE = "mc2-AAAAAAAAAAAAAAAAAAAAAA-coldcoldcoldcold";
const NOT_YOURS = { ok: false, detail: "that isn't one of your computers" };
const WHO = "name the project and its orchestrator";
const SEAT = { room: "r", agent: "a", agentPk: "pk" };

const ODD: Record<Exclude<Takes, "remoteHere">, { given: unknown[][]; meets: Meets }> = {
  setRelayUrl: { given: [[], [7], [{}], [["https://relay.example"]]], meets: { refused: "that isn't a relay URL" } },
  createPerson: { given: [[], [7], [{ replace: "x" }], ["x".repeat(5_000)]], meets: { refused: "a person's name must be a short text" } },
  saveChannels: { given: [[], [7], [{}]], meets: { refused: "bad channel list" } },
  migrateChannels: { given: [[], [7], [[null, 7, "x"]]], meets: { answers: 0 } },
  forgetComputer: { given: [[], [7], [{}]], meets: { answers: undefined } },
  forgetPhone: { given: [[], ["x"], [{}]], meets: { answers: undefined } },
  devSignIn: { given: [[], [7], [{}]], meets: { refused: "a name to sign in with must be a short text" } },
  enrollAnswer: { given: [[], [7], [{}]], meets: { refused: "the device that asks must be a short text" } },
  enrollConfirm: { given: [["id"], ["id", 123456], ["id", {}]], meets: { refused: "the digits must be a short text" } },
  enrollDeny: { given: [[], [7], [["id"]]], meets: { refused: "the device that asks must be a short text" } },
  forgetDevice: { given: [[], [7], [{}]], meets: { refused: "the device must be a short text" } },
  renewDevice: { given: [[], [7], [{}]], meets: { refused: "the device must be a short text" } },
  cancelStartOver: { given: [[], [7], [{}]], meets: { refused: "the new start to cancel must be a short text" } },
  keepAgents: {
    given: [[CODE], [CODE, {}], [CODE, "x"]],
    meets: { refused: "the agents to keep come as a list" },
  },
  deleteOldPrivate: { given: [[], [7], ["--all"]], meets: { refused: "look at the old private messages before deleting them" } },
  startAgent: { given: [[], [7], [{}]], meets: { refused: "starting an agent needs its project" } },
  stopAgent: { given: [[], [7], [{}]], meets: { refused: "stopping an agent needs its project" } },
  switchAgent: { given: [[], [7], [{}]], meets: { refused: "switching an agent needs its project" } },
  agentSession: { given: [[], [7], [{}]], meets: { refused: "a session needs its project and agent" } },
  agentsDoing: { given: [[], [7], [{}]], meets: { refused: "name the project" } },
  leadReach: { given: [[], [7], [{}]], meets: { refused: WHO } },
  leadSend: { given: [[], [7], [SEAT]], meets: { refused: "a message needs its project" } },
  leadWithdraw: { given: [[SEAT], [SEAT, 7], [SEAT, { id: "x" }], [SEAT, { id: "x", from: "me", body: 7 }]], meets: { refused: "name the message to take back" } },
  leadTurns: { given: [[], [7], [{}]], meets: { refused: WHO } },
  searchMeaning: { given: [[], [7], [{ query: 7, items: [] }]], meets: { refused: "a search by meaning names a query" } },
  setTypesafeKey: { given: [[], [7], [{}]], meets: { answers: { ok: false, why: "malformed" } } },
  windowControl: { given: [[], [7], ["quit"]], meets: { refused: "a window control is" } },
  setUpdateTrack: { given: [[], [7], ["beta"]], meets: { refused: "an update track is" } },
  openExternal: { given: [[], [7], [["https://example.com"]]], meets: { refused: "only http(s) links open outside" } },
  copyText: { given: [[], [7], [{}]], meets: { refused: "that text is too big to copy" } },
  saveFile: {
    given: [
      [7, "text"],
      [{}, "text"],
      [undefined, "text"],
    ],
    meets: { refused: "a file's name must be a short text" },
  },
  chooseFolder: { given: [[], [7], [{}]], meets: { refused: "a starting folder is a path" } },
  setBadge: { given: [[], ["3"], [{}]], meets: { refused: "a badge is a count" } },
  setAppearance: { given: [[], [7], ["Dark"]], meets: { refused: "an appearance is" } },
  uiError: { given: [[], [7], [{}]], meets: { refused: "a UI error is a message" } },
  pageError: { given: [[], [7], [{}]], meets: { refused: "a UI error is a message" } },
  closeTaken: { given: [[], ["1"], [1.5]], meets: { refused: "a close request is a whole number" } },
  setPersonalities: { given: [[], [7], [[7]]], meets: { refused: "personalit" } },
  setContextLine: { given: [[], [7], ["maybe"]], meets: { refused: "setContextLine takes on or off" } },
  setHooks: { given: [[], ["claude"], [7, "on"]], meets: { refused: "setHooks takes" } },
  setWake: { given: [[], [7, "a", "on"], ["0".repeat(32), "--all", "on"]], meets: { refused: "setWake takes" } },
  settingsOn: { given: [[], [7], [{}]], meets: { answers: NOT_YOURS } },
  placesOn: { given: [[], [7], [{}]], meets: { answers: NOT_YOURS } },
  foldersOn: { given: [[], [7, 7], [{}, {}]], meets: { answers: NOT_YOURS } },
  startAgentOn: { given: [[], [7, 7], [{}, {}]], meets: { answers: NOT_YOURS } },
  stopAgentOn: { given: [[], [7, 7], [{}, {}]], meets: { answers: NOT_YOURS } },
};

const homes: string[] = [];
const homeBefore = process.env["KIWI_HOME"];
afterAll(() => {
  if (homeBefore === undefined) delete process.env["KIWI_HOME"];
  else process.env["KIWI_HOME"] = homeBefore;
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

const kept = (): string => JSON.stringify({ ...store, migrated: undefined, phones: store.phones ?? [] });

describe("what the page sends is checked before anything runs", () => {
  for (const [name, { given, meets }] of Object.entries(ODD)) {
    test(name, async () => {
      const before = kept();
      shell.did.length = 0;
      for (const args of given) {
        const got = await answer(table, name, args).then(
          (value) => ({ value }),
          (e: unknown) => ({ refused: e }),
        );
        if ("refused" in meets) {
          if (!("refused" in got)) throw new Error(`${name}(${JSON.stringify(args)}) was taken`);
          expect(got.refused).toBeInstanceOf(Error);
          expect(got.refused).not.toBeInstanceOf(TypeError);
          expect((got.refused as Error).message).toContain(meets.refused);
        } else expect(got).toEqual({ value: meets.answers });
      }
      expect(kept()).toBe(before);
      expect(shell.did.filter((d) => d !== "push store")).toEqual([]);
    });
  }

  test.each([
    [[CODE, [null]], "an agent's key must be a short text"],
    [[CODE, [{ pk: 1, from: "x" }]], "an agent's key must be a short text"],
    [[CODE, [{ pk: "x" }]], "the key of the computer the agent was started from must be a short text"],
    [[CODE, [{ pk: "x", from: "" }]], "the key of the computer the agent was started from is missing"],
    [[7, []], "the project's code must be a short text"],
  ])("keepAgents %j", async (args, why) => {
    await expect(answer(table, "keepAgents", args)).rejects.toThrow(why);
  });

  test.skipIf(process.platform === "win32")("remoteHere passes on only a yes or a no; anything else just asks how it stands", async () => {
    const home = mkdtempSync(join(tmpdir(), "kiwi-page-calls-"));
    homes.push(home);
    process.env["KIWI_HOME"] = home;
    const asked: unknown[] = [];
    const daemon = Bun.listen({
      unix: daemonSocketPath(),
      socket: {
        data: (socket, data) => {
          const { id, ...rest } = JSON.parse(data.toString()) as { id: number };
          asked.push(rest);
          socket.write(`${JSON.stringify({ id, ok: true, on: false, online: true })}\n`);
        },
      },
    });
    try {
      for (const args of [[], [7], ["yes"], [{ on: true }], [true]]) expect(await answer(table, "remoteHere", args)).toEqual({ on: false, online: true });
    } finally {
      daemon.stop(true);
    }
    const plain = { verb: "remote" };
    expect(asked).toEqual([plain, plain, plain, plain, { verb: "remote", on: true }]);
  });

  test("a call the app doesn't have is refused, and so are arguments that aren't a list", async () => {
    await expect(answer(table, "toString", [])).rejects.toThrow("the app has no such call");
    await expect(answer(table, "setBadge", { 0: 3 })).rejects.toThrow("setBadge takes its arguments as a list");
  });
});

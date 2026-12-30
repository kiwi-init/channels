import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinedAlias } from "../src/cli/commands/join.ts";
import { loadConfig, restoreAside, saveConfig, setAside, type Config } from "../src/config.ts";
import { forgetGone } from "../src/config/aside.ts";
import { identityDir, keyAfter } from "../src/config/identities.ts";
import { forgetMember } from "../src/config/wipe.ts";

let home = "";
const before = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-forget-"));
  process.env.KIWI_HOME = home;
});

afterEach(() => {
  if (before === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = before;
  rmSync(home, { recursive: true, force: true });
});

const channel = (roomId: string) => ({ roomId, ownerPk: "boss-pk", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-a" });
const ash = { roomId: "r1", pk: "ash-pk" };
const ashKey = { name: "ash", pk: "ash-pk" };
const fileOf = (room: string, file: string) => join(identityDir(room), `${file}.json`);

function kept(room: string, keys: Record<string, object>): Config {
  rmSync(join(home, "identities"), { recursive: true, force: true });
  mkdirSync(identityDir(room), { recursive: true });
  for (const [file, key] of Object.entries(keys)) writeFileSync(fileOf(room, file), JSON.stringify(key));
  const cfg = { channels: { main: channel(room) } };
  saveConfig(cfg);
  return cfg;
}

test("nothing goes when the name is another room now, or the key another key", () => {
  for (const [room, key] of [
    ["r2", ashKey],
    ["r1", { name: "ash", pk: "another-pk" }],
  ] as const) {
    const cfg = kept(room, { ash: key });
    expect(() => forgetMember("main", "ash", ash)).toThrow("no longer");
    expect(() => forgetGone("main", "ash", ash, "removed")).toThrow("no longer");
    expect(existsSync(fileOf(room, "ash"))).toBe(true);
    expect(loadConfig()).toEqual(cfg);
  }
  kept("r1", { ash: { name: "ash", pk: "another-pk" } });
  expect(() => forgetGone("main", "ash", ash, "closed")).toThrow("no longer");
  expect(existsSync(fileOf("r1", "ash"))).toBe(true);
  const cfg = kept("r2", { ash: ashKey });
  expect(() => forgetGone("main", "ash", ash, "closed")).toThrow("no longer");
  expect(() => setAside("main", { roomId: "r1", pk: "boss-pk" })).toThrow("no longer");
  expect(loadConfig()).toEqual(cfg);
});

test("the owner's key stays whatever its file is called, and a key in doubt keeps all", () => {
  for (const [theirs, kind] of [
    [{ name: "boss", pk: "boss-pk" }, "agent-forgotten"],
    [{ name: "ash", pk: "boss-pk" }, "owner-stays"],
    [{ name: "boss" }, "unread-stays"],
    [{ pk: "boss-pk" }, "unread-stays"],
  ] as const)
    for (const why of ["closed", "removed"] as const) {
      kept("r1", { ash: ashKey, odd: theirs });
      expect(forgetGone("main", "ash", ash, why).kind).toBe(kind);
      expect(existsSync(fileOf("r1", "odd"))).toBe(true);
      expect(existsSync(fileOf("r1", "ash"))).toBe(kind !== "agent-forgotten");
      expect(Object.keys(loadConfig().channels)).toEqual(["main"]);
    }
  kept("r1", { ash: ashKey });
  expect(forgetGone("main", "ash", ash, "closed").kind).toBe("forgotten");
  expect(existsSync(identityDir("r1"))).toBe(false);
});

test("the owner's key stays when its file carries another name", () => {
  const boss = { roomId: "r1", pk: "boss-pk" };
  const cfg = kept("r1", { ash: { name: "boss", pk: "boss-pk" }, boss: ashKey });
  for (const why of ["closed", "removed"] as const) {
    expect(forgetGone("main", "ash", boss, why).kind).toBe("owner-stays");
    expect(() => forgetGone("main", "ash", ash, why)).toThrow("no longer");
  }
  expect(() => forgetMember("main", "ash", boss)).toThrow('owns "main"');
  for (const file of ["ash", "boss"]) expect(existsSync(fileOf("r1", file))).toBe(true);
  expect(loadConfig()).toEqual(cfg);
});

test("a closed answer to a key that left meanwhile keeps the other keys", () => {
  const cfg = kept("r1", { finch: { name: "finch", pk: "finch-pk" } });
  expect(forgetGone("main", "ash", ash, "closed").kind).toBe("others-stay");
  expect(existsSync(fileOf("r1", "finch"))).toBe(true);
  expect(loadConfig()).toEqual(cfg);
  kept("r1", {});
  expect(forgetGone("main", "ash", ash, "closed").kind).toBe("forgotten");
  expect(loadConfig().channels).toEqual({});
});

const secret = (name: string, sk = `${name}-sk`) => ({ name, pk: `${name}-pk`, sk });

test("a member always leaves, and a channel owned with that key has its own copy then", () => {
  const mine = { ...channel("r2"), ownerPk: ash.pk };
  for (const part of ["channels", "aside"] as const)
    for (const copy of [null, "r2/ash.json", "ash.json"])
      for (const how of ["leave", "removed", "closed"] as const) {
        const cfg = kept("r1", { ash: secret("ash") });
        saveConfig(part === "aside" ? { ...cfg, aside: { mine } } : { channels: { ...cfg.channels, mine } });
        mkdirSync(identityDir("r2"), { recursive: true });
        if (copy) writeFileSync(join(home, "identities", copy), JSON.stringify(secret("ash")));
        if (how === "leave") forgetMember("main", "ash", ash);
        else expect(forgetGone("main", "ash", ash, how).kind).toBe("forgotten");
        const left = loadConfig();
        expect(Object.keys(left.channels)).toEqual(part === "aside" ? [] : ["mine"]);
        expect(existsSync(fileOf("r1", "ash"))).toBe(false);
        expect(JSON.parse(readFileSync(join(home, "identities", copy ?? "r2/ash.json"), "utf8"))).toEqual(secret("ash"));
        expect(keyAfter(left, "ash", ash)).toContain("another channel uses it");
      }
});

test("a key that another channel may still need stays in its file, and the member still leaves", () => {
  const mine = { ...channel("r2"), ownerPk: ash.pk };
  const cases = [
    { mine: "torn", key: secret("ash"), why: 'the entry "mine" in config.json can\'t be read' },
    { mine: { ...mine, ownerPk: 1 }, key: secret("ash"), why: 'the entry "mine" in config.json can\'t be read' },
    { mine: { ...mine, roomId: 1 }, key: secret("ash"), why: 'the entry "mine" in config.json can\'t be read' },
    { mine, key: { ...ashKey, xsk: "ash-xsk" }, why: "it is incomplete and another channel uses it" },
  ];
  const beside: Record<string, object>[] = [{}, { finch: secret("finch") }];
  for (const c of cases)
    for (const part of ["channels", "aside"] as const)
      for (const others of beside)
        for (const how of ["leave", "removed", "closed"] as const) {
          const { channels } = kept("r1", { ash: c.key, ...others });
          const main = { ...channels["main"], as: "ash" };
          writeFileSync(join(home, "config.json"), JSON.stringify(part === "aside" ? { channels: { main }, aside: { mine: c.mine } } : { channels: { main, mine: c.mine } }));
          if (how === "leave") forgetMember("main", "ash", ash);
          else expect(forgetGone("main", "ash", ash, how).kind).toBe(how === "closed" && "finch" in others ? "others-stay" : "forgotten");
          const left = loadConfig();
          expect(left.channels["main"]?.as).toBe("finch" in others ? "finch" : undefined);
          expect(Object.hasOwn(left.channels, "main")).toBe("finch" in others);
          expect(JSON.parse(readFileSync(fileOf("r1", "ash"), "utf8"))).toEqual(c.key);
          expect(existsSync(identityDir("r2"))).toBe(false);
          expect(keyAfter(left, "ash", ash)).toContain(`stays in ${fileOf("r1", "ash")}, because ${c.why}`);
        }
  const { channels } = kept("r1", { ash: ashKey });
  saveConfig({ channels: { ...channels, mine } });
  forgetMember("main", "ash", ash);
  expect(existsSync(fileOf("r1", "ash"))).toBe(false);
});

test("an agent leaves a closed channel while another's key has to stay, and is told which", () => {
  const mine = { ...channel("r2"), ownerPk: ash.pk };
  for (const [entry, key] of [
    [mine, { ...ashKey, xsk: "ash-xsk" }],
    ["torn", secret("ash")],
  ] as const) {
    const { channels } = kept("r1", { ash: key, finch: secret("finch") });
    writeFileSync(join(home, "config.json"), JSON.stringify({ channels: { main: { ...channels["main"], as: "finch" } }, aside: { mine: entry } }));
    const said = forgetGone("main", "finch", { roomId: "r1", pk: "finch-pk" }, "closed");
    expect(said.kind === "others-stay" && said.keys.join()).toContain(`ash's key stays in ${fileOf("r1", "ash")}, because`);
    expect(JSON.parse(readFileSync(fileOf("r1", "ash"), "utf8"))).toEqual(key);
    expect(existsSync(fileOf("r1", "finch"))).toBe(entry === "torn");
    expect(loadConfig().channels["main"]?.as).toBe("ash");
  }
});

test("two members leave one after the other, and nothing of the channel stays", () => {
  const { channels } = kept("r1", { ash: secret("ash"), finch: secret("finch") });
  saveConfig({ channels: { ...channels, mine: { ...channel("r2"), ownerPk: ash.pk } } });
  forgetMember("main", "ash", ash);
  expect([existsSync(fileOf("r1", "ash")), existsSync(fileOf("r2", "ash"))]).toEqual([false, true]);
  expect(Object.keys(loadConfig().channels)).toEqual(["main", "mine"]);
  forgetMember("main", "finch", { roomId: "r1", pk: "finch-pk" });
  expect(Object.keys(loadConfig().channels)).toEqual(["mine"]);
  expect(existsSync(identityDir("r1"))).toBe(false);
});

test("a file without the same secret part is no copy, and a key that can't be copied stays", () => {
  const owns = (roomId: string) => ({ ...channel(roomId), ownerPk: ash.pk });
  const other = { ash: ashKey, "ash-2": secret("ash", "another-sk") };
  const { channels } = kept("r1", { ash: secret("ash") });
  mkdirSync(identityDir("r2"), { recursive: true });
  for (const [file, key] of Object.entries(other)) writeFileSync(fileOf("r2", file), JSON.stringify(key));
  saveConfig({ channels: { ...channels, mine: owns("r2") } });
  forgetMember("main", "ash", ash);
  const read = (file: string) => JSON.parse(readFileSync(fileOf("r2", file), "utf8")) as object;
  expect([read("ash"), read("ash-2"), read("ash-3")]).toEqual([other.ash, other["ash-2"], { ...secret("ash"), name: "ash-3" }]);

  const cfg = { ...kept("r1", { ash: secret("ash") }), aside: { mine: owns("r3") } };
  saveConfig(cfg);
  writeFileSync(identityDir("r3"), "a file where a folder belongs");
  expect(() => forgetMember("main", "ash", ash)).toThrow("couldn't copy ash's key");
  expect(existsSync(fileOf("r1", "ash"))).toBe(true);
  expect(loadConfig()).toEqual(cfg);
});

test("in a closed channel a file that holds another name stays, and the member still leaves", () => {
  kept("r1", { ash: ashKey, robin: { name: "finch", pk: "finch-pk" } });
  expect(forgetGone("main", "ash", ash, "closed").kind).toBe("others-stay");
  expect([existsSync(fileOf("r1", "ash")), existsSync(fileOf("r1", "robin"))]).toEqual([false, true]);
});

test("a torn file beside the owner's key keeps the agent's key too", () => {
  kept("r1", { ash: ashKey, boss: { name: "boss", pk: "boss-pk" }, odd: {} });
  expect(forgetGone("main", "ash", ash, "closed").kind).toBe("unread-stays");
  expect(existsSync(fileOf("r1", "ash"))).toBe(true);
});

test("a new name is free among the channels and those set aside", () => {
  saveConfig({ channels: { proj: channel("r3") }, aside: { proj: channel("r1"), "proj-2": channel("r2") } });
  expect(restoreAside("proj")).toBe("proj-3");
  saveConfig({ channels: { proj: channel("r3"), "proj-2": channel("r2") }, aside: { proj: channel("r1") } });
  expect(setAside("proj", { roomId: "r3", pk: "boss-pk" })).toBe("proj-3");
  const full: Config = { channels: { "ch-abcdef": channel("r1"), "ch-abcdefgh": channel("r2") }, aside: { "ch-abcdefgh-2": channel("r3") } };
  expect(joinedAlias(full, "abcdefghij")).toBe("ch-abcdefgh-3");
});

test("a new channel never takes the name of one that is set aside", () => {
  const cfg: Config = { channels: {}, aside: { proj: channel("r1") } };
  expect(joinedAlias(cfg, "abcdefgh", undefined, "Proj")).toBe("proj-abcd");
  expect(() => joinedAlias(cfg, "abcdefgh", "proj")).toThrow("belongs to a channel set aside");
  expect(joinedAlias({ channels: {} }, "abcdefgh", undefined, "Proj")).toBe("proj");
});

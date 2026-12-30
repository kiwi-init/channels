import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { DEFAULT_RELAY } from "@kiwi/core/relay-url.ts";
import type { KeysPort, KiwiBridge, StoreSnapshot } from "../desktop/src/bridge.ts";
import { makeBridge, type BridgeTransport, type Call, type CallArgs, type CallValue, type Handlers, type Push, type Pushes } from "../desktop/src/calls.ts";
import { useHost } from "../desktop/src/host.ts";
import { handlers } from "../desktop/src/ipc/handlers.ts";
import { MAX_SAVE_BYTES } from "../desktop/src/save-file.ts";
import { openStore, store, type StoreFile } from "../desktop/src/store.ts";
import { fakeHost } from "./fake-host.ts";

const shell = fakeHost();
useHost(shell.host);
const saved: StoreFile[] = [];
openStore({ where: () => "memory", load: () => ({ ok: true, file: null, resave: false }), save: (file) => void saved.push(structuredClone(file)) });

const snapshot: StoreSnapshot = { relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] };
const channels: KeysPort = { request: () => new Promise(() => {}), onPush: () => () => {}, onRestart: () => () => {} };

interface Pushed {
  subs: Map<Push, Set<(value: never) => void>>;
  emit<P extends Push>(name: P, value: Pushes[P]): void;
  listen: BridgeTransport["listen"];
}

function pushes(): Pushed {
  const subs = new Map<Push, Set<(value: never) => void>>();
  return {
    subs,
    emit: (name, value) => {
      for (const cb of subs.get(name) ?? []) (cb as (v: typeof value) => void)(value);
    },
    listen: (name, cb) => {
      const set = subs.get(name) ?? new Set();
      set.add(cb);
      subs.set(name, set);
      return () => void set.delete(cb);
    },
  };
}

function inProcess(table: Handlers): BridgeTransport["call"] {
  return function call<K extends Call>(name: K, ...args: CallArgs<K>): Promise<CallValue<K>> {
    const fn: Handlers[K] = table[name];
    return Promise.resolve().then(() => fn(...args));
  };
}

describe("window.kiwi on any transport", () => {
  test("every call goes out under its own name with its arguments, and main has exactly one handler for each", async () => {
    const seen: { name: Call; args: unknown[] }[] = [];
    const bridge = makeBridge({
      snapshot,
      channels,
      listen: pushes().listen,
      call: (name, ...args) => {
        seen.push({ name, args });
        return Promise.reject(new Error(name));
      },
    });
    const isCall = (key: keyof KiwiBridge): key is Call => typeof bridge[key] === "function" && key !== "getSnapshot" && !/^on[A-Z]/.test(key);
    const called: Call[] = [];
    for (const name of (Object.keys(bridge) as (keyof KiwiBridge)[]).filter(isCall)) {
      const out: unknown = Reflect.apply(bridge[name], bridge, [`${name} 1`, `${name} 2`, `${name} 3`, `${name} 4`]);
      await expect(out).rejects.toThrow(name);
      called.push(name);
    }
    expect(seen.map((s) => s.name)).toEqual(called);
    for (const s of seen) for (const arg of s.args) expect(String(arg).startsWith(`${s.name} `)).toBe(true);
    expect(seen.find((s) => s.name === "settingsOn")?.args).toEqual(["settingsOn 1"]);
    expect(seen.find((s) => s.name === "setWake")?.args).toEqual(["setWake 1", "setWake 2", "setWake 3"]);
    expect(Object.keys(handlers(shell.host)).sort()).toEqual([...called].sort());
  });

  test("each on* hears its own push, stops when unsubscribed, and getSnapshot follows store pushes", () => {
    const bus = pushes();
    const bridge = makeBridge({ snapshot, channels, listen: bus.listen, call: () => Promise.reject(new Error("no calls here")) });
    const heard: string[] = [];
    const offs = [
      bridge.onStore((s) => heard.push(`store ${s.relayUrl}`)),
      bridge.onUpdate((u) => heard.push(`update ${u.version}`)),
      bridge.onGithubCode((c) => heard.push(`githubCode ${c.code}`)),
      bridge.onDeepLink((url) => heard.push(`deepLink ${url}`)),
      bridge.onTextStep((step) => heard.push(`textStep ${step}`)),
      bridge.onFrost((on) => heard.push(`frost ${on}`)),
      bridge.onAccent((color) => heard.push(`accent ${color}`)),
    ];
    const moved = { ...snapshot, relayUrl: "https://moved.example" };
    bus.emit("store", moved);
    bus.emit("update", { version: "0.27.0", state: "ready", url: "https://github.com/kiwi-init/channels/releases/tag/v0.27.0" });
    bus.emit("githubCode", { code: "ABCD-1234", url: "https://github.com/login/device" });
    bus.emit("deepLink", "kiwi://join/mc2-abc");
    bus.emit("textStep", "bigger");
    bus.emit("frost", false);
    bus.emit("accent", "#0a84ff");
    bus.emit("accent", null);
    expect(heard).toEqual(["store https://moved.example", "update 0.27.0", "githubCode ABCD-1234", "deepLink kiwi://join/mc2-abc", "textStep bigger", "frost false", "accent #0a84ff", "accent null"]);
    expect(bridge.getSnapshot()).toBe(moved);
    expect(bridge.relayUrl).toBe("https://relay.example");
    for (const off of offs) off();
    bus.emit("deepLink", "kiwi://join/mc2-later");
    expect(heard).toHaveLength(8);
    expect(bus.subs.get("store")?.size).toBe(1);
  });
});

describe("main's handlers reach the shell only through the host", () => {
  const { host, did, told } = shell;
  const bus = pushes();
  const bridge = makeBridge({ snapshot, channels, listen: bus.listen, call: inProcess(handlers(host)) });

  test("the update restart is the host's", async () => {
    expect(await bridge.installUpdate()).toBe(false);
    expect(did).toEqual(["restart"]);
  });

  test("the page's news count goes to the app icon's badge; anything but a whole count of zero or more is refused", async () => {
    did.length = 0;
    await bridge.setBadge(3);
    await bridge.setBadge(0);
    for (const bad of [-1, 2.5, Number.NaN]) await expect(bridge.setBadge(bad)).rejects.toThrow("a badge is a count of zero or more");
    expect(did).toEqual(["badge 3", "badge 0"]);
  });

  test("the page's haptic taps the trackpad through the host; anything but alignment, levelChange or generic is refused", async () => {
    did.length = 0;
    await bridge.haptic("alignment");
    await bridge.haptic("generic");
    for (const bad of ["", "Alignment", "boom"]) await expect(bridge.haptic(bad as "levelChange")).rejects.toThrow("a haptic is alignment, levelChange or generic");
    expect(did).toEqual(["haptic alignment", "haptic generic"]);
  });

  test("the page's theme reaches the window's appearance; anything but system, light or dark is refused", async () => {
    did.length = 0;
    await bridge.setAppearance("dark");
    await bridge.setAppearance("system");
    for (const bad of ["Dark", "", "aqua"]) await expect(bridge.setAppearance(bad as "dark")).rejects.toThrow("an appearance is system, light or dark");
    expect(did).toEqual(["appearance dark", "appearance system"]);
  });

  test("the page gets the system's accent color as the host reads it, or null where there's none (T1278)", async () => {
    expect(await bridge.getAccentColor()).toBeNull();
    const tinted = makeBridge({ snapshot, channels, listen: bus.listen, call: inProcess(handlers({ ...host, accentColor: () => "#0a84ff" })) });
    expect(await tinted.getAccentColor()).toBe("#0a84ff");
  });

  test("a link that isn't http(s) never reaches the host's browser", async () => {
    did.length = 0;
    await expect(bridge.openExternal("file:///etc/passwd")).rejects.toThrow("only http(s) links open outside");
    expect(did).toEqual([]);
  });

  test("the page's copy reaches the host's own clipboard; text past the size cap or not text never does (#2322)", async () => {
    did.length = 0;
    await bridge.copyText("kiwi join https://relay.example/c --nick nova");
    await expect(bridge.copyText("x".repeat(MAX_SAVE_BYTES + 1))).rejects.toThrow("that text is too big to copy");
    await expect(bridge.copyText(42 as unknown as string)).rejects.toThrow("that text is too big to copy");
    expect(did).toEqual(["copy"]);
  });

  test("the folder picker opens at the typed folder, ~ is home, and anything else opens at home", async () => {
    did.length = 0;
    const home = homedir();
    expect(await bridge.chooseFolder("")).toBe("/picked/folder");
    await bridge.chooseFolder("~/code/app");
    await bridge.chooseFolder("/srv/repo");
    await bridge.chooseFolder("relative/path");
    await expect(bridge.chooseFolder(42 as unknown as string)).rejects.toThrow("a starting folder is a path");
    expect(did).toEqual([`folder ${home}`, `folder ${home}/code/app`, "folder /srv/repo", `folder ${home}`]);
  });

  test("release candidates are off on a stable build; turning them on saves, reloads the page into the new look, and asking again changes nothing", async () => {
    did.length = 0;
    expect(await bridge.updateTrack()).toBe("stable");
    await expect(bridge.setUpdateTrack("beta" as "rc")).rejects.toThrow("an update track is stable or rc");
    expect(await bridge.setUpdateTrack("rc")).toBe("rc");
    expect(store.track).toBe("rc");
    expect(await bridge.setUpdateTrack("rc")).toBe("rc");
    expect(await bridge.updateTrack()).toBe("rc");
    expect(await bridge.setUpdateTrack("stable")).toBe("stable");
    expect(did).toEqual(["push store", "reload", "push store", "reload"]);
    told.length = 0;
  });

  test("a new relay is saved, told to the keys and reloads the page; a bad one changes nothing", async () => {
    did.length = 0;
    await expect(bridge.setRelayUrl("ftp://relay.example")).rejects.toThrow("that isn't a relay URL");
    expect({ did, told, relay: store.relayUrl }).toEqual({ did: [], told: [], relay: DEFAULT_RELAY });
    expect(await bridge.setRelayUrl("https://relay.example/")).toBe("https://relay.example");
    expect({ did, told, relay: store.relayUrl }).toEqual({
      did: ["push store", "reload"],
      told: [
        { type: "seats", relay: "https://relay.example", seats: [], person: null, mine: [], signedOut: false },
        { type: "relay", relay: "https://relay.example" },
      ],
      relay: "https://relay.example",
    });
    expect(saved.at(-1)?.relayUrl).toBe("https://relay.example");
  });

  test("a bad argument is refused under the call's name before anything runs", async () => {
    await expect(bridge.setContextLine("maybe" as "on")).rejects.toThrow("setContextLine takes on or off");
  });
});

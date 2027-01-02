import { describe, expect, test } from "bun:test";

import { elKeySources, keyService } from "../desktop/src/keys-el.ts";
import type { KeyDeps, SecretItem } from "../desktop/src/secrets.ts";

function deps(start: Record<string, string> = {}): { deps: KeyDeps; items: Map<string, string> } {
  const items = new Map(Object.entries(start));
  const at = (i: SecretItem): string => `${i.service}/${i.name}`;
  return {
    items,
    deps: {
      secrets: {
        get: async (i) => items.get(at(i)) ?? null,
        set: async ({ value, ...i }) => void items.set(at(i), value),
        delete: async (i) => items.delete(at(i)),
      },
      libsecret: () => null,
      keyringSays: async (i) => ({ kind: items.has(at(i)) ? "held" : "not-held" }),
    },
  };
}

describe("the store key", () => {
  test("lives where the older app kept it: the bundle id on a Mac, Channels elsewhere once packaged, and the dev id while not", () => {
    expect(keyService("com.kiwiinit.channels", true, "darwin")).toBe("com.kiwiinit.channels");
    expect(keyService("com.kiwiinit.channels", true, "linux")).toBe("Channels");
    expect(keyService("com.kiwiinit.channels", true, "win32")).toBe("Channels");
    expect(keyService("com.kiwiinit.channels.dev", false, "linux")).toBe("com.kiwiinit.channels.dev");
  });

  test("on a Mac it reads the older app's item and its ready mark, and the old app's key as Safe Storage", async () => {
    const d = deps({ "com.kiwiinit.channels/store-key": "a2V5", "kiwi-desktop Safe Storage/kiwi-desktop Key": "old" });
    const k = elKeySources("com.kiwiinit.channels", "darwin", d.deps);
    expect(await k.key.get()).toBe("a2V5");
    await k.key.finish("a2V5");
    expect(d.items.has("com.kiwiinit.channels/store-key-ready")).toBe(true);
    expect(await k.legacy("kiwi-desktop")).toEqual(["old"]);
    expect(await k.legacy("Kiwi")).toEqual([]);
  });

  test("on Linux and Windows it reads the same items as the older app, under the service given", async () => {
    const d = deps({ "Channels/store-key": "bGludXg=" });
    expect(await elKeySources("Channels", "linux", d.deps).key.get()).toBe("bGludXg=");
    expect(await elKeySources("Channels", "win32", d.deps).key.get()).toBe("bGludXg=");
    expect(await elKeySources("com.kiwiinit.channels.dev", "win32", d.deps).key.get()).toBeNull();
  });
});

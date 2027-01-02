import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { elKeySources } from "../desktop/src/keys-el.ts";
import { secretTool, type SecretTool } from "../desktop/src/secret-tool.ts";
import { keychainKey, openStore, seal, STORE_FILE, type OpenStore } from "../desktop/src/store-v2.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function slowKeyring(step: "lookup" | "store", seconds: number) {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-secret-tool-"));
  dirs.push(dir);
  const file = join(dir, "secret-tool");
  const [begun, log] = [join(dir, "begun"), join(dir, "log")];
  writeFileSync(
    file,
    `#!/bin/sh
echo "begin $1" >> "${log}"
if [ "$1" = "${step}" ] && [ ! -e "${begun}" ]; then
  touch "${begun}"
  ${step === "lookup" ? `exec sleep ${seconds}` : `sleep ${seconds}`}
fi
step=$1
while [ "$1" != account ]; do shift; done
held="${dir}/held-$2"
set -- "$step"
case "$1" in
  lookup) [ -e "$held" ] || { echo "end $1" >> "${log}"; exit 1; }; cat "$held" ;;
  store) cat > "$held" ;;
esac
echo "end $1" >> "${log}"
`,
  );
  chmodSync(file, 0o755);
  const begins = async (): Promise<void> => {
    while (!existsSync(begun)) await Bun.sleep(5);
  };
  return { dir, tool: () => secretTool(() => file), begins, key: () => readFileSync(join(dir, "held-store-key-test"), "utf8"), log: () => readFileSync(log, "utf8").trim().split("\n") };
}

function endsUnread(): SecretTool {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-secret-tool-"));
  dirs.push(dir);
  const file = join(dir, "secret-tool");
  writeFileSync(file, `#!/bin/sh\necho "no session bus" >&2\nexit 1\n`);
  chmodSync(file, 0o755);
  return secretTool(() => file);
}

const opened = (dir: string, tool: SecretTool): Promise<OpenStore> =>
  openStore({ dir, key: keychainKey("Channels Test", "store-key-test", tool.secrets), legacy: async () => ({ kind: "none" }), platform: "linux" });

describe.if(process.platform !== "win32")("quitting while the keyring hasn't answered yet", () => {
  test("a write that is under way ends before the app lets go, and the next start reads the same data with the same key", async () => {
    const k = slowKeyring("store", 0.4);
    writeFileSync(join(k.dir, STORE_FILE), JSON.stringify({ relayUrl: "https://keep.example" }));
    const first = k.tool();
    const opening = opened(k.dir, first);
    await k.begins();
    await first.end();
    expect(k.log().at(-1)).toBe("end store");
    await opening;
    const key = k.key();
    const next = await opened(k.dir, k.tool());
    expect(next).toMatchObject({ kind: "open", sealed: true, json: { relayUrl: "https://keep.example" } });
    expect(k.key()).toBe(key);
    expect(await opened(k.dir, k.tool())).toMatchObject({ kind: "open", sealed: true, json: { relayUrl: "https://keep.example" } });
  });

  test("a read that waits for the password is ended at once, and nothing asks the keyring after it", async () => {
    const k = slowKeyring("lookup", 60);
    const first = k.tool();
    const opening = opened(k.dir, first);
    await k.begins();
    const asked = performance.now();
    await first.end();
    expect(performance.now() - asked).toBeLessThan(5_000);
    await opening;
    expect(k.log()).toEqual(["begin lookup"]);
    await expect(first.secrets.get({ service: "Channels Test", name: "store-key-test" })).rejects.toThrow("Channels is quitting");
  });
});

describe.if(process.platform !== "win32")("a secret-tool that ends before it read its input", () => {
  test("a save says what the tool said, and no error goes past it", async () => {
    const loose: unknown[] = [];
    const caught = (e: unknown) => void loose.push(e);
    process.on("uncaughtException", caught);
    try {
      const saving = endsUnread().secrets.set({ service: "Channels Test", name: "store-key-test", value: "x".repeat(1_000_000) });
      await expect(saving).rejects.toThrow("no session bus");
      await Bun.sleep(20);
    } finally {
      process.off("uncaughtException", caught);
    }
    expect(loose).toEqual([]);
  });
});

const LOCKED_SEARCH = `printf '[/1]\\nlabel = \\nschema = org.freedesktop.Secret.Generic\\n'; echo "secret-tool: Cannot get secret of a locked object" >&2; exit 0`;
const NO_KEYRING = `echo "secret-tool: The name org.freedesktop.secrets was not provided by any .service files" >&2; exit 1`;

function answering(says: { lookup: string; store?: string; search: string }): { dir: string; open: () => Promise<OpenStore>; tool: SecretTool } {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-secret-tool-"));
  dirs.push(dir);
  const file = join(dir, "secret-tool");
  writeFileSync(file, `#!/bin/sh\ncase "$1" in\n  lookup) ${says.lookup} ;;\n  store) ${says.store ?? "exit 1"} ;;\n  search) ${says.search} ;;\nesac\n`);
  chmodSync(file, 0o755);
  const tool = secretTool(() => file, 300);
  const keys = elKeySources("Channels Test", "linux", { secrets: tool.secrets, libsecret: () => null, keyringSays: tool.keyringSays });
  return { dir, tool, open: () => openStore({ dir, key: keys.key, legacy: async () => ({ kind: "none" }), platform: "linux" }) };
}

describe.if(process.platform !== "win32")("what the app's own secret-tool says about the keyring decides what an empty answer means", () => {
  const item = { service: "Channels Test", name: "store-key" };
  const sealedIn = (dir: string): Buffer => {
    const raw = seal("{}", randomBytes(32));
    writeFileSync(join(dir, STORE_FILE), raw);
    return raw;
  };

  test("a key that's there is held, also while locked; an empty list isn't; no answer and no keyring are told apart", async () => {
    const says = (search: string) => answering({ lookup: "exit 1", search }).tool.keyringSays(item);
    expect(await says(LOCKED_SEARCH)).toBe("held");
    expect(await says("exit 0")).toBe("not-held");
    expect(await says("exec sleep 20")).toBe("no-answer");
    expect(await says(NO_KEYRING)).toBe("no-keyring");
  });

  test("a cancelled window on a sealed store is a locked keyring, and so is a keyring that doesn't answer; the store stays as it was", async () => {
    for (const search of [LOCKED_SEARCH, "exec sleep 20"]) {
      const k = answering({ lookup: "exit 1", search });
      const raw = sealedIn(k.dir);
      expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "locked" });
      expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
    }
  });

  test("a sealed store whose key is nowhere is still the lost key", async () => {
    const k = answering({ lookup: "exit 1", search: "exit 0" });
    sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "keyless" });
  });

  test("an item a failed save left empty holds no key: a first start makes one in its place, and a sealed store's key is lost, not locked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-empty-item-"));
    dirs.push(dir);
    const item = (name: string) => `"${join(dir, name)}"`;
    const last = 'while [ "$1" != account ]; do shift; done';
    const keyring = { lookup: `${last}; [ -e ${item("$2")} ] || exit 1; cat ${item("$2")}`, store: `${last}; cat > ${item("$2")}`, search: LOCKED_SEARCH };
    writeFileSync(join(dir, "store-key"), "");
    const first = answering(keyring);
    expect(await first.open()).toMatchObject({ kind: "open", sealed: true });
    expect(readFileSync(join(dir, "store-key"), "utf8")).toHaveLength(44);
    writeFileSync(join(dir, "store-key"), "");
    const raw = readFileSync(join(first.dir, STORE_FILE));
    expect(await first.open()).toMatchObject({ kind: "unreadable", cause: "keyless" });
    expect(readFileSync(join(first.dir, STORE_FILE)).equals(raw)).toBe(true);
  });

  test("a first start waits for the keyring and writes no store until it took the key", async () => {
    const k = answering({ lookup: "exit 1", store: "exit 1", search: "exit 0" });
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "locked" });
    expect(existsSync(join(k.dir, STORE_FILE))).toBe(false);
  });

  test("quitting a first start while the keyring's window is open writes no store", async () => {
    const begun = join(tmpdir(), `kiwi-asked-${randomBytes(6).toString("hex")}`);
    dirs.push(begun);
    const k = answering({ lookup: `touch "${begun}"; exec sleep 20`, search: "exit 0" });
    const opening = k.open();
    while (!existsSync(begun)) await Bun.sleep(5);
    await k.tool.end();
    expect(await opening).toMatchObject({ kind: "unreadable", cause: "locked" });
    expect(existsSync(join(k.dir, STORE_FILE))).toBe(false);
  });

  test("a desktop with no keyring at all starts as it did", async () => {
    const k = answering({ lookup: NO_KEYRING, store: NO_KEYRING, search: NO_KEYRING });
    expect(await k.open()).toMatchObject({ kind: "open", sealed: false });
  });
});

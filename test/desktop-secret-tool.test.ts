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
const failing = (words: string, code = 1): string => `printf '%s\\n' '${words.replaceAll("'", "'\\''")}' >&2; exit ${code}`;
const NO_KEYRING_WORDS: [string, string][] = [
  ["no session bus and no screen", "secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY"],
  ["no session bus, in plain quotes", "secret-tool: Failed to execute child process ?dbus-launch? (No such file or directory)"],
  ["no session bus, in curly quotes", "secret-tool: Failed to execute child process “dbus-launch” (No such file or directory)"],
  ["an address with no bus behind it", "secret-tool: Could not connect: No such file or directory"],
  ["a bus with no service for secrets", "secret-tool: The name org.freedesktop.secrets was not provided by any .service files"],
  ["the same on dbus-broker", "secret-tool: The name is not activatable"],
];
const NO_LIBRARY: [string, string][] = [
  ["it's missing", failing("/app/resources/secret-tool: error while loading shared libraries: libsecret-1.so.0: cannot open shared object file: No such file or directory", 127)],
  ["it's too old", failing("/app/resources/secret-tool: symbol lookup error: libsecret-1.so.0: undefined symbol: g_task_set_static_name", 127)],
  ["the app's own needs a newer system", failing("/app/resources/secret-tool: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by libgcrypt.so.20)")],
];
const NO_ANSWER: [string, string][] = [
  ["the service ends at once", failing("secret-tool: Error calling StartServiceByName for org.freedesktop.secrets: Process org.freedesktop.secrets exited with status 1")],
  [
    "the service's program is missing",
    failing("secret-tool: Error calling StartServiceByName for org.freedesktop.secrets: Failed to execute program org.freedesktop.secrets: No such file or directory"),
  ],
  ["the bus has died", failing("secret-tool: Could not connect: Connection refused")],
  ["the bus drops the call", failing("secret-tool: Error receiving data: Connection reset by peer")],
  ["the service goes while it's asked", failing("secret-tool: Message recipient disconnected from message bus without replying")],
  ["KWallet's key exchange fails", failing("secret-tool: Client public key size is invalid")],
  ["it fails with no words", "exit 1"],
  ["an older tool doesn't know the question", failing("usage: secret-tool lookup attribute value ...", 2)],
  ["the tool ends by a signal", "kill -KILL $$"],
  ["it never answers", "exec sleep 20"],
];
const NO_KEYRING = failing("secret-tool: The name org.freedesktop.secrets was not provided by any .service files");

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

  const says = (search: string) => answering({ lookup: "exit 1", search }).tool.keyringSays(item);

  test("a key that's there is held, also while locked, and an empty list isn't", async () => {
    expect(await says(LOCKED_SEARCH)).toEqual({ kind: "held" });
    expect(await says("exit 0")).toEqual({ kind: "not-held" });
  });

  test("it's asked in one language, whatever the desktop's is", async () => {
    const before = process.env["LC_ALL"];
    process.env["LC_ALL"] = "pt_BR.UTF-8";
    try {
      expect(await says(`[ "$LC_ALL" = C ] && exit 0; echo held`)).toEqual({ kind: "not-held" });
    } finally {
      if (before === undefined) delete process.env["LC_ALL"];
      else process.env["LC_ALL"] = before;
    }
  });

  test.each(NO_KEYRING_WORDS)("no keyring: %s, and a first start opens as it did", async (_, words) => {
    expect(await says(failing(words))).toEqual({ kind: "no-keyring" });
    const k = answering({ lookup: failing(words), store: failing(words), search: failing(words) });
    expect(await k.open()).toMatchObject({ kind: "open", sealed: false });
  });

  test.each(NO_ANSWER)("no answer: %s, so a first start writes no store, and a sealed store's key isn't called lost", async (_, search) => {
    expect(await says(search)).toMatchObject({ kind: "no-answer" });
    const first = answering({ lookup: failing("secret-tool: it failed for a moment"), search });
    expect(await first.open()).toMatchObject({ kind: "unreadable", cause: "silent" });
    expect(existsSync(join(first.dir, STORE_FILE))).toBe(false);
    const k = answering({ lookup: "exit 1", search });
    const raw = sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "silent" });
    expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
  });

  test("without the computer's libsecret it asks with the one the app ships, and with the computer's own where there is one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-own-libs-"));
    dirs.push(dir);
    const file = join(dir, "secret-tool");
    const needsOwn = (own: boolean): SecretTool => {
      writeFileSync(
        file,
        `#!/bin/sh\necho "\${LD_LIBRARY_PATH:-none}" >> "${dir}/asked"\n${own ? `[ "$LD_LIBRARY_PATH" = "${dir}/secret-tool-libs" ] || { echo "$0: error while loading shared libraries: libsecret-1.so.0: cannot open shared object file" >&2; exit 127; }\n` : ""}echo a-value\n`,
      );
      chmodSync(file, 0o755);
      return secretTool(() => file);
    };
    const asked = (): string[] => readFileSync(join(dir, "asked"), "utf8").trim().split("\n");
    const tool = needsOwn(true);
    const values = await Promise.all([tool.secrets.get(item), tool.secrets.get(item)]);
    expect(values.map((v) => v?.trim())).toEqual(["a-value", "a-value"]);
    expect(await tool.keyringSays(item)).toEqual({ kind: "held" });
    expect(asked().at(-1)).toBe(`${dir}/secret-tool-libs`);
    rmSync(join(dir, "asked"));
    await needsOwn(false).secrets.get(item);
    expect(asked()).toEqual(["none"]);
  });

  test.each(NO_LIBRARY)("no library: %s, so nothing is written and the page says which to install", async (_, fails) => {
    expect(await says(fails)).toMatchObject({ kind: "no-library" });
    const k = answering({ lookup: fails, store: fails, search: fails });
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "library" });
    expect(existsSync(join(k.dir, STORE_FILE))).toBe(false);
    const raw = sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "library" });
    expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
  });

  test("once the library is installed, asking again uses it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-installed-"));
    dirs.push(dir);
    const file = join(dir, "secret-tool");
    writeFileSync(file, `#!/bin/sh\n[ -z "$LD_LIBRARY_PATH" ] && [ -e "${dir}/installed" ] && exit 0\necho "error while loading shared libraries" >&2\nexit 127\n`);
    chmodSync(file, 0o755);
    const tool = secretTool(() => file);
    expect(await tool.keyringSays(item)).toMatchObject({ kind: "no-library" });
    writeFileSync(join(dir, "installed"), "");
    expect(await tool.keyringSays(item)).toEqual({ kind: "not-held" });
  });

  test("a tool that can't be started is no answer", async () => {
    expect(await secretTool(() => join(tmpdir(), "no-such-secret-tool")).keyringSays(item)).toMatchObject({ kind: "no-answer" });
  });

  test("KWallet's cancelled window says how to go on, and the store stays as it is", async () => {
    const k = answering({ lookup: failing("secret-tool: Can't find item at path /"), search: LOCKED_SEARCH });
    const raw = sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "locked" });
    expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
  });

  test("a key that can't be read while the keyring has stopped answering says so", async () => {
    const k = answering({ lookup: failing("secret-tool: Could not connect: Connection refused"), search: failing("secret-tool: Could not connect: Connection refused") });
    const raw = sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "silent" });
    expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
  });

  test("a sealed store where no keyring is there any more isn't called locked, and stays as it is", async () => {
    const k = answering({ lookup: NO_KEYRING, search: NO_KEYRING });
    const raw = sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "silent" });
    expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
  });

  test("a keyring that just answered is there, whatever the next answer says", async () => {
    const k = answering({ lookup: "exit 1", search: NO_KEYRING });
    sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "locked" });
  });

  test("a cancelled window on a sealed store is a locked keyring, and the store stays as it was", async () => {
    const k = answering({ lookup: "exit 1", search: LOCKED_SEARCH });
    const raw = sealedIn(k.dir);
    expect(await k.open()).toMatchObject({ kind: "unreadable", cause: "locked" });
    expect(readFileSync(join(k.dir, STORE_FILE)).equals(raw)).toBe(true);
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
    expect(await opening).toMatchObject({ kind: "unreadable", cause: "silent" });
    expect(existsSync(join(k.dir, STORE_FILE))).toBe(false);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { secretTool, type SecretTool } from "../desktop/src/secret-tool.ts";
import { keychainKey, openStore, STORE_FILE, type OpenStore } from "../desktop/src/store-v2.ts";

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

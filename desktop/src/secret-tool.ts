import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { childEnv } from "./child-env.ts";
import type { KeyringSays, SecretItem, Secrets } from "./secrets.ts";

const BUN_SCHEMA = "com.oven-sh.bun.Secret";
const TOOL_MS = 30_000;
const SEARCH_MS = 5_000;
const OWN_LIBS = "secret-tool-libs";

const NO_KEYRING = [
  "Cannot autolaunch D-Bus without X11 $DISPLAY",
  /Failed to execute child process \S*dbus-launch\S* \(No such file or directory\)/,
  "Could not connect: No such file or directory",
  "The name org.freedesktop.secrets was not provided by any .service files",
  "The name is not activatable",
];

const neverStarted = ({ code, err }: Ran): boolean => code === 127 || /version `GLIBC_\S+' not found/.test(err);

const provesNoKeyring = (words: string): boolean => NO_KEYRING.some((sign) => (typeof sign === "string" ? words.includes(sign) : sign.test(words)));

interface Ran {
  code: number | null;
  out: string;
  err: string;
}

export function secretToolPath(resources: string | undefined = process.resourcesPath, exists: (file: string) => boolean = fs.existsSync): string {
  const bundled = resources ? path.join(resources, "secret-tool") : null;
  return bundled && exists(bundled) ? bundled : "secret-tool";
}

const fields = (attributes: Record<string, string>): string[] => Object.entries(attributes).flat();

const libraryPath = (dir: string | null): NodeJS.ProcessEnv => (dir ? { LD_LIBRARY_PATH: dir } : {});

const bunItem = ({ service, name }: SecretItem): Record<string, string> => ({ service, account: name });

export interface SecretTool {
  secrets: Secrets;
  libsecret(application: string): Promise<string | null>;
  keyringSays(item: SecretItem): Promise<KeyringSays>;
  end(): Promise<void>;
}

export function secretTool(file: () => string = secretToolPath, searchMs: number = SEARCH_MS): SecretTool {
  const reads = new Set<ChildProcess>();
  const running = new Set<Promise<Ran>>();
  let ending = false;
  let ownLibs: string | null = null;

  const spawned = (args: readonly string[], libs: string | null, input?: string, timeout: number = TOOL_MS, from?: NodeJS.ProcessEnv): Promise<Ran> =>
    new Promise((resolve, reject) => {
      const child = execFile(file(), args, { timeout, env: { ...childEnv(from), ...libraryPath(libs) }, encoding: "utf8", maxBuffer: 1 << 20 }, (err, out, stderr) => {
        reads.delete(child);
        const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
        if (err?.killed) reject(new Error(`the keyring didn't answer secret-tool ${args[0]}`));
        else if (err && code === null) reject(new Error(`secret-tool didn't run: ${err.message}`));
        else resolve({ code, out, err: stderr });
      });
      if (args[0] !== "store" && args[0] !== "clear") reads.add(child);
      child.stdin?.on("error", () => {
        // The tool ended before it read its input: its exit code and its words say why.
      });
      child.stdin?.end(input);
    });

  async function run(args: readonly string[], input?: string, timeout?: number, from?: NodeJS.ProcessEnv): Promise<Ran> {
    if (ending) throw new Error("secret-tool didn't run: Channels is quitting");
    const libs = ownLibs;
    const ran = spawned(args, libs, input, timeout, from);
    running.add(ran);
    const ended = await ran.finally(() => running.delete(ran));
    if (!neverStarted(ended)) return ended;
    if (libs || !path.isAbsolute(file())) {
      ownLibs = null;
      return ended;
    }
    ownLibs = path.join(path.dirname(file()), OWN_LIBS);
    return run(args, input, timeout, from);
  }

  async function lookup(attributes: Record<string, string>): Promise<string | null> {
    const ran = await run(["lookup", ...fields(attributes)]);
    if (ran.code === 0) return ran.out;
    if (ran.code === 1 && !ran.err.trim()) return null;
    throw new Error(`secret-tool couldn't read the Secret Service: ${ran.err.trim() || `exit ${ran.code}`}`);
  }

  return {
    secrets: {
      get: (item) => lookup(bunItem(item)),
      set: async ({ value, ...item }) => {
        const ran = await run(["store", `--label=${item.service}/${item.name}`, ...fields(bunItem(item)), "xdg:schema", BUN_SCHEMA], value);
        if (ran.code !== 0) throw new Error(`secret-tool couldn't save to the Secret Service: ${ran.err.trim() || `exit ${ran.code}`}`);
      },
      delete: async (item) => {
        if ((await lookup(bunItem(item))) === null) return false;
        const ran = await run(["clear", ...fields(bunItem(item))]);
        if (ran.code !== 0) throw new Error(`secret-tool couldn't delete from the Secret Service: ${ran.err.trim() || `exit ${ran.code}`}`);
        return true;
      },
    },
    libsecret: (application) => lookup({ application }),
    keyringSays: async (item) => {
      try {
        const ran = await run(["search", ...fields(bunItem(item))], undefined, searchMs, { ...process.env, LC_ALL: "C" });
        if (ran.code === 0) return { kind: ran.out.trim() ? "held" : "not-held" };
        if (provesNoKeyring(ran.err)) return { kind: "no-keyring" };
        return { kind: neverStarted(ran) ? "no-library" : "no-answer", why: ran.err.trim() || `secret-tool ended with ${ran.code}` };
      } catch (e) {
        // It didn't start, was ended or took too long: nothing of that proves there's no keyring.
        return { kind: "no-answer", why: e instanceof Error ? e.message : String(e) };
      }
    },
    end: async () => {
      ending = true;
      for (const child of reads) child.kill("SIGKILL");
      await Promise.allSettled(running);
    },
  };
}

let shared: SecretTool | undefined;

export const appSecretTool = (): SecretTool => (shared ??= secretTool());

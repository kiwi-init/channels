import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { childEnv } from "./child-env.ts";
import type { SecretItem, Secrets } from "./secrets.ts";

const BUN_SCHEMA = "com.oven-sh.bun.Secret";
const TOOL_MS = 30_000;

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

const bunItem = ({ service, name }: SecretItem): Record<string, string> => ({ service, account: name });

export interface SecretTool {
  secrets: Secrets;
  libsecret(application: string): Promise<string | null>;
  end(): Promise<void>;
}

export function secretTool(file: () => string = secretToolPath): SecretTool {
  const reads = new Set<ChildProcess>();
  const running = new Set<Promise<Ran>>();
  let ending = false;

  const spawned = (args: readonly string[], input?: string): Promise<Ran> =>
    new Promise((resolve, reject) => {
      const child = execFile(file(), args, { timeout: TOOL_MS, env: childEnv(), encoding: "utf8", maxBuffer: 1 << 20 }, (err, out, stderr) => {
        reads.delete(child);
        const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
        if (err && code === null) reject(new Error(`secret-tool didn't run: ${err.message}`));
        else resolve({ code, out, err: stderr });
      });
      if (args[0] === "lookup") reads.add(child);
      child.stdin?.on("error", () => {
        // The tool ended before it read its input: its exit code and its words say why.
      });
      child.stdin?.end(input);
    });

  async function run(args: readonly string[], input?: string): Promise<Ran> {
    if (ending) throw new Error("secret-tool didn't run: Channels is quitting");
    const ran = spawned(args, input);
    running.add(ran);
    try {
      return await ran;
    } finally {
      running.delete(ran);
    }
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
    end: async () => {
      ending = true;
      for (const child of reads) child.kill("SIGKILL");
      await Promise.allSettled(running);
    },
  };
}

let shared: SecretTool | undefined;

export const appSecretTool = (): SecretTool => (shared ??= secretTool());

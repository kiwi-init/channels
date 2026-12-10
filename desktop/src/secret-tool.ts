import { execFile } from "node:child_process";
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

const secretTool = (args: readonly string[], input?: string): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = execFile(secretToolPath(), args, { timeout: TOOL_MS, env: childEnv(), encoding: "utf8", maxBuffer: 1 << 20 }, (err, out, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      if (err && code === null) reject(new Error(`secret-tool didn't run: ${err.message}`));
      else resolve({ code, out, err: stderr });
    });
    child.stdin?.end(input ?? "");
  });

const fields = (attributes: Record<string, string>): string[] => Object.entries(attributes).flat();

async function secretToolLookup(attributes: Record<string, string>): Promise<string | null> {
  const ran = await secretTool(["lookup", ...fields(attributes)]);
  if (ran.code === 0) return ran.out;
  if (ran.code === 1 && !ran.err.trim()) return null;
  throw new Error(`secret-tool couldn't read the Secret Service: ${ran.err.trim() || `exit ${ran.code}`}`);
}

const bunItem = ({ service, name }: SecretItem): Record<string, string> => ({ service, account: name });

export const secretToolSecrets: Secrets = {
  get: (item) => secretToolLookup(bunItem(item)),
  set: async ({ value, ...item }) => {
    const ran = await secretTool(["store", `--label=${item.service}/${item.name}`, ...fields(bunItem(item)), "xdg:schema", BUN_SCHEMA], value);
    if (ran.code !== 0) throw new Error(`secret-tool couldn't save to the Secret Service: ${ran.err.trim() || `exit ${ran.code}`}`);
  },
  delete: async (item) => {
    if ((await secretToolLookup(bunItem(item))) === null) return false;
    const ran = await secretTool(["clear", ...fields(bunItem(item))]);
    if (ran.code !== 0) throw new Error(`secret-tool couldn't delete from the Secret Service: ${ran.err.trim() || `exit ${ran.code}`}`);
    return true;
  },
};

export const secretToolLibsecret = (application: string): Promise<string | null> => secretToolLookup({ application });

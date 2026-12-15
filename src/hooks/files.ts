import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function readJson(p: string): Record<string, unknown> {
  if (!existsSync(p)) return {};
  const parsed: unknown = JSON.parse(readFileSync(p, "utf8"));
  if (!isRecord(parsed)) throw new Error("not a JSON object");
  return parsed;
}

export function writeJson(p: string, value: unknown): void {
  writeWhole(p, JSON.stringify(value, null, 2) + "\n");
}

export function writeWhole(p: string, text: string): void {
  mkdirSync(dirname(p), { recursive: true });
  if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(p)) return void writeFileSync(p, text);
  const real = existsSync(p) ? realpathSync(p) : p;
  const mode = statSync(real, { throwIfNoEntry: false })?.mode;
  const tmp = `${real}.${process.pid}.kiwi-tmp`;
  try {
    writeFileSync(tmp, text);
    if (mode !== undefined) chmodSync(tmp, mode & 0o7777);
    renameSync(tmp, real);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseToml(text: string): Record<string, unknown> {
  const parsed: unknown = Bun.TOML.parse(text);
  if (!isRecord(parsed)) throw new Error("not a TOML table");
  return parsed;
}

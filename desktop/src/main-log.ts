import fs from "node:fs";
import path from "node:path";

import { host } from "./host.ts";

export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const head = err.message ? `${err.name}: ${err.message}` : err.name;
  const stack = err.stack ?? "";
  if (stack.startsWith(head)) return stack;
  return stack ? `${head}\n${stack}` : head;
}

const MAX_CAUSES = 5;

export function causedText(err: unknown): string {
  const said: string[] = [];
  let at: unknown = err;
  do {
    said.push(errorText(at));
    at = at instanceof Error ? at.cause : undefined;
  } while (at !== undefined && at !== null && said.length <= MAX_CAUSES);
  return said.join("\ncaused by: ");
}

function errorLine(err: unknown, at: Date): string {
  return `${at.toISOString()} ${causedText(err).replace(/\n/g, "\n  ")}\n`;
}

export const logFile = (): string => path.join(host().app.path("logs"), "main.log");

export const MAIN_LOG_KEEP_BYTES = 1_000_000;

function onlyOurs(file: string): number {
  const at = fs.statSync(file, { throwIfNoEntry: false });
  if (at && process.platform !== "win32" && (at.mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  return at?.size ?? 0;
}

function append(text: string): void {
  try {
    const file = logFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    onlyOurs(`${file}.1`);
    if (onlyOurs(file) > MAIN_LOG_KEEP_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, text, { mode: 0o600 });
  } catch {
    // Nowhere left to write it; the app keeps running either way.
  }
}

export const logMainError = (err: unknown): void => append(errorLine(err, new Date()));

export const logMainLine = (line: string, at: Date = new Date()): void => append(`${at.toISOString()} ${line.replace(/\s*\n\s*/g, " ")}\n`);

export function catchMainErrors(): void {
  process.on("uncaughtException", logMainError);
  process.on("unhandledRejection", logMainError);
}

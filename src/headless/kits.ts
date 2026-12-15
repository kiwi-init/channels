import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { versionIn, type HarnessRow } from "@kiwi/core/harnesses.ts";
import { CLAUDE_KIT, KIT_PROBED, effortChoice, readKit, type Choice, type Kit, type Kits } from "@kiwi/core/kits.ts";
import { isAcpHarness, isSpawnHarness, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
import { loginPath } from "../login-shell.ts";
import { acpArgv } from "./acp.ts";
import { home, writePrivate } from "../config/paths.ts";
import { bunSpawner } from "./process.ts";
import { record, rpcOver, str } from "./rpc.ts";
import type { Spawner } from "./session.ts";

type Json = Record<string, unknown>;

const PROBE_MS = 10_000;
const FRESH_MS = 24 * 60 * 60_000;
const FAILED_MS = 10 * 60_000;
const VERSION_MS = 5_000;
const NOT_A_CHOICE = new Set(["default", "auto", "none"]);

function optionOf(opened: Json, category: string): { choices: Choice[]; current: string | null } | null {
  const options = Array.isArray(opened.configOptions) ? opened.configOptions.map(record) : [];
  const hit = options.find((o) => o.category === category);
  if (!hit) return null;
  const choices = (Array.isArray(hit.options) ? hit.options.map(record) : []).flatMap((o): Choice[] => {
    const id = str(o.value);
    return id && !NOT_A_CHOICE.has(id) ? [{ id, label: str(o.name) ?? id }] : [];
  });
  const said = str(hit.currentValue);
  const current = said && choices.some((c) => c.id === said) ? said : (choices.find((c) => c.id === "medium") ?? choices[0])?.id;
  return { choices, current: current ?? null };
}

export function kitFromSession(opened: Json): Kit | null {
  const model = optionOf(opened, "model");
  if (!model?.choices.length) return null;
  const effort = optionOf(opened, "thought_level");
  return { models: model.choices, efforts: effort?.choices ?? [], model: model.current, effort: effort?.current ?? null, complete: true };
}

const withLoginPath = async (): Promise<Record<string, string | undefined>> => ({ ...process.env, PATH: [process.env.PATH, await loginPath()].filter(Boolean).join(delimiter) });

async function probeAcp(bin: string, harness: SpawnHarness, spawn: Spawner = bunSpawner): Promise<Kit | null> {
  if (!isAcpHarness(harness)) return null;
  const env = await withLoginPath();
  const cwd = mkdtempSync(join(tmpdir(), "kiwi-kit-"));
  const proc = spawn(acpArgv(harness, bin), cwd, env);
  const rpc = rpcOver(proc, { notification: () => {}, request: async () => ({ outcome: { outcome: "cancelled" } }) }, { jsonrpc: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), PROBE_MS)));
  const ask = (async () => {
    const caps = record(record(await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })).agentCapabilities);
    const opened = record(await rpc.request("session/new", { cwd, mcpServers: [] }));
    const sessionId = str(opened.sessionId);
    const can = record(caps.sessionCapabilities);
    const drop = can.delete ? "session/delete" : can.close ? "session/close" : null;
    if (sessionId && drop) await rpc.request(drop, { sessionId }).catch(() => null);
    return kitFromSession(opened);
  })();
  try {
    return await Promise.race([ask.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
    proc.closeInput();
    proc.kill("SIGTERM");
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function codexKit(env: Record<string, string | undefined> = process.env): Kit | null {
  const file = join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  if (!existsSync(file)) return null;
  const toml = readFileSync(file, "utf8").split(/^\s*\[/m)[0] ?? "";
  const said = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\n]{1,120})"`, "m").exec(toml)?.[1] ?? null;
  const model = said("model");
  if (!model) return null;
  const effort = said("model_reasoning_effort");
  return { models: [{ id: model, label: model }], efforts: effort ? [effortChoice(effort)] : [], model, effort };
}

interface Saved {
  at: number;
  harness: SpawnHarness;
  path: string;
  version: string;
  kit: Kit | null;
  last?: Kit;
}

const file = () => join(home(), "agents", "kits.json");

function readSaved(): Saved[] {
  try {
    const raw = JSON.parse(readFileSync(file(), "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((x): Saved[] => {
      const s = record(x);
      const kit = s.kit === null ? null : readKit(s.kit);
      const version = str(s.version);
      const last = s.last === undefined ? null : readKit(s.last);
      return (kit || s.kit === null) && version && isSpawnHarness(s.harness) && typeof s.at === "number" && typeof s.path === "string"
        ? [{ at: s.at, harness: s.harness, path: s.path, version, kit, ...(last ? { last } : {}) }]
        : [];
    });
  } catch {
    // No catalog yet, or one that can't be read: every harness is asked again.
    return [];
  }
}

function keep(entry: Saved): void {
  try {
    const path = file();
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    const others = readSaved().filter((s) => !(s.harness === entry.harness && s.path === entry.path));
    writePrivate(tmp, JSON.stringify([...others, entry], null, 2) + "\n");
    renameSync(tmp, path);
  } catch {
    // A home Kiwi can't write to: the harness is asked again next time.
  }
}

const asking = new Map<string, Promise<Kit | null>>();

const fresh = (s: Saved, now: number): boolean => now - s.at < (s.kit ? FRESH_MS : FAILED_MS);

const served = (s: Saved | undefined): Kit | undefined => s?.kit ?? s?.last;

function fileId(path: string): string {
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? `file:${st.ino}:${st.mtimeMs}:${st.size}` : "file:none";
}

export async function kitsFor(rows: readonly HarnessRow[], now = Date.now(), probe: (bin: string, harness: SpawnHarness) => Promise<Kit | null> = probeAcp, wait = true): Promise<Kits> {
  const kits: Kits = { claude: CLAUDE_KIT };
  const codex = codexKit();
  if (codex) kits.codex = codex;
  const saved = readSaved();
  await Promise.all(
    rows.map(async (row) => {
      if (!isSpawnHarness(row.harness) || !KIT_PROBED.includes(row.harness) || !row.path) return;
      const { harness, path } = { harness: row.harness, path: row.path };
      const version = row.version ?? fileId(path);
      const mine = saved.filter((s) => s.harness === harness && s.path === path);
      const known = mine.find((s) => s.version === version && fresh(s, now));
      if (known) {
        const kit = served(known);
        if (kit) kits[harness] = kit;
        return;
      }
      const last = mine.map(served).find(Boolean);
      const key = `${path}\u0000${version}`;
      const pending =
        asking.get(key) ??
        Promise.resolve()
          .then(() => probe(path, harness))
          .catch(() => null)
          .then((kit) => {
            keep({ at: now, harness, path, version, kit, ...(!kit && last ? { last } : {}) });
            return kit ?? last ?? null;
          })
          .finally(() => asking.delete(key));
      asking.set(key, pending);
      const kit = wait ? await pending : last;
      if (kit) kits[harness] = kit;
    }),
  );
  return kits;
}

export async function versionOf(bin: string): Promise<string | null> {
  const env = await withLoginPath();
  try {
    const ran = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe", timeout: VERSION_MS, env });
    return versionIn(`${ran.stdout.toString()}\n${ran.stderr.toString()}`);
  } catch {
    // A binary that won't say its version: its catalog is keyed by the file instead.
    return null;
  }
}

export async function kitFor(harness: SpawnHarness, bin: string): Promise<Kit | undefined> {
  const kits = await kitsFor([{ harness, path: bin, version: await versionOf(bin), wake: null, why: null }]);
  return kits[harness];
}

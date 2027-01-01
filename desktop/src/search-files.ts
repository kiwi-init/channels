import { readdir, rm } from "node:fs/promises";
import path from "node:path";

async function cutShort(file: string): Promise<{ at: string; pid: number }[]> {
  const dir = path.dirname(file);
  const stale = new RegExp(`^${path.basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d+)\\.tmp$`);
  const names = await readdir(dir).catch(() => []);
  return names.flatMap((name) => {
    const pid = stale.exec(name)?.[1];
    return pid ? [{ at: path.join(dir, name), pid: Number(pid) }] : [];
  });
}

const gone = (files: readonly { at: string }[]): Promise<unknown> => Promise.all(files.map(({ at }) => rm(at, { force: true }).catch(() => null)));

export async function sweepStaleSaves(file: string): Promise<void> {
  await gone((await cutShort(file)).filter(({ pid }) => pid !== process.pid));
}

export async function removeIndexFile(file: string): Promise<void> {
  await gone([{ at: file }, ...(await cutShort(file))]);
}

const INDEX = /^([0-9a-f]{32}-[A-Za-z0-9_-]+\.idx)(?:\.\d+\.tmp)?$/;

export async function sweepLeftIndexes(dir: string, kept: readonly string[]): Promise<void> {
  const ours = new Set(kept);
  if (!ours.size) return;
  const names = await readdir(dir).catch(() => []);
  await gone(
    names.flatMap((name) => {
      const whole = INDEX.exec(name)?.[1];
      if (!whole || ours.has(whole)) return [];
      return [{ at: path.join(dir, name) }];
    }),
  );
}

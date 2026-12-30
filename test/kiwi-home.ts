import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    // Not there yet: its folder says where it will be.
    const up = dirname(path);
    return up === path ? path : join(real(up), basename(path));
  }
};

const personal = (): string[] => [".kiwi", ".channels"].map((dir) => real(join(userInfo().homedir, dir)));

export function ownHome(env: Env): Env {
  const said = env["KIWI_HOME"] || env["CHANNELS_HOME"];
  const base = env["HOME"] || homedir();
  const used = said ? [resolve(said)] : [join(base, ".kiwi"), join(base, ".channels")];
  const theirs = used.find((home) => personal().includes(real(home)));
  if (theirs) throw new Error(`a test may not run Kiwi in ${theirs}, this person's own home: give it a scratch KIWI_HOME`);
  return said ? { ...env, KIWI_HOME: said, CHANNELS_HOME: said } : env;
}

export const runsKiwi = (cmd: readonly string[]): boolean =>
  cmd.some((part) => /[\\/](src[\\/]cli[\\/]main|test[\\/](parity|owner)-cli)\.ts$/.test(part) || (!!part && part === process.env["KIWI_PARITY_BIN"]));

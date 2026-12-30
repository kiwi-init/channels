import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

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

export const PERSON_ENV = "KIWI_TEST_PERSON_HOME";

export function notePerson(): void {
  process.env[PERSON_ENV] = userInfo().homedir;
}

const person = (): string => process.env[PERSON_ENV] || userInfo().homedir;

const personal = (): string[] => [".kiwi", ".channels"].map((dir) => real(join(person(), dir)));

export function ownHome(env: Env): Env {
  const home = env["KIWI_HOME"] || env["CHANNELS_HOME"];
  if (!home || !isAbsolute(home)) throw new Error(`a test that runs Kiwi names its scratch home in KIWI_HOME, as a whole path${home ? `, not ${home}` : ""}`);
  if (personal().includes(real(home))) throw new Error(`a test may not run Kiwi in ${home}, this person's own home: give it a scratch KIWI_HOME`);
  return { ...env, KIWI_HOME: home, CHANNELS_HOME: home, [PERSON_ENV]: person() };
}

export const NO_HOME = { KIWI_HOME: undefined, CHANNELS_HOME: undefined };

export const runsKiwi = (cmd: readonly string[]): boolean =>
  cmd.some((part) => /(?:^|[\\/])(src[\\/]cli[\\/]main|test[\\/](parity|owner)-cli)\.ts$/.test(part) || (!!part && part === process.env["KIWI_PARITY_BIN"]));

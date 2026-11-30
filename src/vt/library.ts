import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export const GHOSTTY_VT_VERSION = "1.0.2";

type Env = Record<string, string | undefined>;

export function libraryName(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "libkiwi-vt.dylib";
  if (platform === "win32") return "kiwi-vt.dll";
  return "libkiwi-vt.so";
}

export function repoLibraryDir(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(import.meta.dir, "..", "..", ".cache", "kiwi-vt", GHOSTTY_VT_VERSION, `${platform}-${arch}`);
}

export function libraryCandidates(env: Env = process.env, execPath: string = process.execPath): string[] {
  const name = libraryName();
  return [env.KIWI_VT_LIB, join(dirname(execPath), name), join(dirname(execPath), "..", "Resources", name), join(repoLibraryDir(), name)].filter((p): p is string => !!p);
}

export function findLibrary(env: Env = process.env, execPath: string = process.execPath): string | null {
  return libraryCandidates(env, execPath).find((p) => existsSync(p)) ?? null;
}

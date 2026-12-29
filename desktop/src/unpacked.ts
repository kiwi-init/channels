import fs from "node:fs";
import path from "node:path";

import { ownAppImage } from "./update-asset.ts";

export function unpackedCopy(env: NodeJS.ProcessEnv, exe: string): string | null {
  const dir = env["APPDIR"];
  return dir && /^appimage_extracted_[0-9a-f]{32}$/.test(path.basename(dir)) && ownAppImage(env["APPIMAGE"], dir, exe) ? dir : null;
}

export function dropUnpackedCopy(env: NodeJS.ProcessEnv, exe: string): void {
  const dir = unpackedCopy(env, exe);
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // What can't be deleted stays in the temp folder, and the next start writes over it.
  }
}

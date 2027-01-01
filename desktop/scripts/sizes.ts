import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const MB = 1024 ** 2;

export const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)}MB`;

export function sizeOf(path: string): number {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
}

export interface TaskPlace {
  computer: string;
  path: string;
  branch: string | null;
  head: string;
}

const COMPUTER_MAX = 100;
const PATH_MAX = 500;
const BRANCH_MAX = 255;
const HOLD_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DRIVE_RE = /^[A-Za-z]:[\\/]/;

const filled = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max;

export const isHoldId = (x: unknown): x is string => typeof x === "string" && HOLD_RE.test(x);

export const isFullPath = (path: string): boolean => path.startsWith("/") || DRIVE_RE.test(path);

const folderKey = (path: string): string => (DRIVE_RE.test(path) ? path.slice(0, 1).toUpperCase() + path.slice(1).replaceAll("\\", "/") : path);

export const sameFolder = (a: string, b: string): boolean => folderKey(a) === folderKey(b);

export function isTaskPlace(x: unknown): x is TaskPlace {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const p = x as Record<string, unknown>;
  return (
    Object.keys(p).length === 4 &&
    filled(p.computer, COMPUTER_MAX) &&
    filled(p.path, PATH_MAX) &&
    isFullPath(p.path) &&
    (p.branch === null || filled(p.branch, BRANCH_MAX)) &&
    typeof p.head === "string" &&
    /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(p.head)
  );
}

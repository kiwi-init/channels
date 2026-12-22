export const KEYS_SERVICE = "Channels Keys";

export interface ChildGone {
  type: string;
  name?: string;
  reason: string;
  exitCode: number;
}

export function childGoneError(d: ChildGone, keysStopped: boolean): Error | null {
  if (d.reason === "clean-exit") return null;
  if (keysStopped && d.name === KEYS_SERVICE && d.reason === "killed") return null;
  return new Error(`Electron's ${d.name ?? d.type} process ended (${d.reason}, exit ${d.exitCode})`);
}

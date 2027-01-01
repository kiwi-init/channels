import { useSyncExternalStore } from "react";

const REDUCE_MOTION = "kiwi:a11y:reduce-motion";

const listeners = new Set<() => void>();
// Private browsing can refuse storage: the toggle then lasts this load.
const memory = new Map<string, string>();

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    memory.set(key, value);
  }
}

const motionReduced = (): boolean => read(REDUCE_MOTION) === "on";

export function setReduceMotion(enabled: boolean): void {
  write(REDUCE_MOTION, enabled ? "on" : "off");
  notify();
}

export const useReduceMotion = (): boolean => useSyncExternalStore(subscribe, motionReduced, () => false);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

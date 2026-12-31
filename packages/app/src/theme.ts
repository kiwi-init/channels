import { useSyncExternalStore } from "react";
import { bridge } from "@kiwi/secrets/secrets.ts";
import type { TextStep } from "../../../desktop/src/text-size.ts";

// Light, dark, or whatever the system says, and how large the text reads.
// Both are per browser. "system" leaves <html> without data-theme so the CSS
// media query decides; the text size scales the type steps (--text-scale), not the page.

export type Appearance = "system" | "light" | "dark";

const KEY = "mc.appearance";
const listeners = new Set<() => void>();

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    // Private or sandboxed storage: the look falls back to its default until it can be read.
    return null;
  }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private or sandboxed storage, or a full disk: the look still changes for this load.
  }
}

function read(): Appearance {
  const v = readStored(KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function apply(a: Appearance) {
  if (a === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = a;
  void bridge()
    ?.setAppearance(a)
    .catch(() => undefined);
}

export function setAppearance(a: Appearance) {
  writeStored(KEY, a === "system" ? null : a);
  apply(a);
  for (const l of listeners) l();
}

export type TextSize = "small" | "default" | "large" | "larger" | "largest";
const TEXT_SIZES: Record<Exclude<TextSize, "default">, number> = { small: 1, large: 1.25, larger: 1.4, largest: 1.6 };
const SIZE_KEY = "mc.text-size";

function readSize(): TextSize {
  const v = readStored(SIZE_KEY);
  return v === "small" || v === "large" || v === "larger" || v === "largest" ? v : "default";
}

/**
 * Text size scales the type, not the page: index.css's type steps multiply by --text-scale, so words
 * grow while the layout (header row, controls, gaps, the traffic lights' place) stays put. (It used to
 * zoom the whole page, which moved and stretched everything.)
 */
function applySize(t: TextSize) {
  const root = document.documentElement.style;
  root.removeProperty("zoom");
  if (t === "default") root.removeProperty("--text-scale");
  else root.setProperty("--text-scale", String(TEXT_SIZES[t]));
}

export function setTextSize(t: TextSize) {
  writeStored(SIZE_KEY, t === "default" ? null : t);
  applySize(t);
  for (const l of listeners) l();
}

export const TEXT_FONTS = ["system", "inter", "lato", "atkinson"] as const;
export type TextFont = (typeof TEXT_FONTS)[number];
const FONT_KEY = "mc.text-font";

export function parseTextFont(v: string | null): TextFont {
  return TEXT_FONTS.find((f) => f === v) ?? "system";
}

function readFont(): TextFont {
  return parseTextFont(readStored(FONT_KEY));
}

function applyFont(f: TextFont) {
  const root = document.documentElement;
  if (f === "system") delete root.dataset.font;
  else root.dataset.font = f;
}

export function setTextFont(f: TextFont) {
  writeStored(FONT_KEY, f === "system" ? null : f);
  applyFont(f);
  for (const l of listeners) l();
}

export function useTextFont(): TextFont {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, readFont);
}

const SIZE_ORDER: TextSize[] = ["small", "default", "large", "larger", "largest"];

export function nextTextSize(t: TextSize, step: TextStep): TextSize {
  if (step === "reset") return "default";
  const i = SIZE_ORDER.indexOf(t) + (step === "bigger" ? 1 : -1);
  return SIZE_ORDER[Math.min(Math.max(i, 0), SIZE_ORDER.length - 1)] ?? t;
}

export function stepTextSize(step: TextStep) {
  setTextSize(nextTextSize(readSize(), step));
}

/** Run once before the first render, so the page never paints in the wrong theme or size. */
export function applyStoredAppearance() {
  apply(read());
  applySize(readSize());
  applyFont(readFont());
}

export function useAppearance(): Appearance {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, read);
}

export function useTextSize(): TextSize {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, readSize);
}

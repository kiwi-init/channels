import { causedText } from "./main-log.ts";

const DOTTED = /(?:[\w-]+\.)*[\w-]{20,}(?:\.[\w-]+)*/g;
const KEY = /[A-Za-z0-9_+/=-]{20,}/g;
const KEY_IN_PATH = /[A-Za-z0-9_+=-]{20,}/g;
const TOKEN = /eyJ[\w-]*(?:\.[\w-]+)+/g;
const FRAME = /^(\s+at (?:.* )?\(?)((?:(?:[a-z]+:)?(?:\/|[A-Za-z]:[\\/]).*|node:[a-z0-9_/-]+):\d+:\d+)(\)?)$/;

const mask = (text: string): string => text.replace(DOTTED, "…").replace(KEY, "…");

const maskLine = (line: string): string => {
  const [, call, place, end] = FRAME.exec(line) ?? [];
  if (call === undefined || place === undefined) return mask(line);
  return `${mask(call)}${place.replace(TOKEN, "…").replace(KEY_IN_PATH, "…")}${end ?? ""}`;
};

export const troubleText = (why: unknown): string => causedText(why).split(/\r?\n/).map(maskLine).join("\n");

import { MAX_BODY_LENGTH } from "@kiwi/core/protocol.ts";
import { cutText } from "@kiwi/core/whole-text.ts";

const QUOTED_CHARS = 140;

function literally(line: string): string {
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const space = longest > 0 ? " " : "";
  return `${fence}${space}${line}${space}${fence}`;
}

export function quotedAbove(answered: string, text: string): string {
  const line = answered.replace(/\s+/g, " ").trim();
  if (!line) return text;
  const words = `> ${literally(line.length > QUOTED_CHARS ? `${cutText(line, QUOTED_CHARS - 1)}…` : line)}\n\n${text}`;
  return words.length > MAX_BODY_LENGTH ? text : words;
}

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { logTails, seatLinks } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-tails-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("when the agents fail, the report carries the last lines of the daemon's and each agent's log", () => {
  const kiwiHome = path.join(scratch(), ".kiwi");
  fs.mkdirSync(path.join(kiwiHome, "agents", "logs"), { recursive: true });
  fs.writeFileSync(path.join(kiwiHome, "daemon.log"), "kiwi daemon up\r\n");
  fs.writeFileSync(path.join(kiwiHome, "agents", "logs", "clever-fox.log"), Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n");
  fs.writeFileSync(path.join(kiwiHome, "agents", "logs", "empty.log"), "");
  const out = logTails(kiwiHome, 3);
  expect(out).toEqual(["#### .kiwi/daemon.log", "", "```", "kiwi daemon up", "```", "", "#### .kiwi/agents/logs/clever-fox.log", "", "```", "line 47", "line 48", "line 49", "```", ""]);
  expect(logTails(path.join(scratch(), ".kiwi"))).toEqual([]);
});

test("when replies go missing, the report says which agents still had a relay link", () => {
  const row = (agent: string, state: object) => ({ agent, channel: "main", harness: "claude", state: { link: "open", unread: 0, wakes: 5, last_close: null, ...state } });
  expect(seatLinks(JSON.stringify([row("clever-fox", {}), row("glad-moose", { link: "gone", unread: 4, wakes: 1, last_close: "1006 dropped" })]))).toEqual([
    "clever-fox: link open, 0 unread, 5 wakes",
    "glad-moose: link gone, 4 unread, 1 wakes, last closed: 1006 dropped",
  ]);
  expect(seatLinks("no daemon\n")).toEqual(["no daemon"]);
});

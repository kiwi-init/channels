import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { GHOSTTY_VT_VERSION, KIWI_VT_ABI, vtLibraryFile, TMUX_VERSION } from "@kiwi/core/node/own-tools.ts";
import { probe } from "../../scripts/ghostty-vt-probe.ts";

const resources = process.argv[2];
if (!resources) {
  console.error("usage: bun desktop/scripts/own-tools-check.ts RESOURCES: the app's Resources folder, which must carry a tmux and a libkiwi-vt that run");
  process.exit(2);
}

const problems: string[] = [];
const tmux = path.join(resources, "tmux");
const vt = path.join(resources, vtLibraryFile());

if (!fs.existsSync(tmux)) problems.push(`the app has no ${tmux}`);
else {
  const said = execFileSync(tmux, ["-V"], { encoding: "utf8" }).trim();
  if (said !== `tmux ${TMUX_VERSION}`) problems.push(`the app's tmux says "${said}", not tmux ${TMUX_VERSION}`);
  const dir = fs.mkdtempSync(path.join(tmpdir(), "kiwi-tmux-"));
  const sock = path.join(dir, "s");
  try {
    execFileSync(tmux, ["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "check", "-x", "80", "-y", "24", 'printf "kiwi-%s\\n" ok; exec sleep 30']);
    let screen = "";
    for (let i = 0; i < 20 && !screen.includes("kiwi-ok"); i++) {
      Bun.sleepSync(100);
      screen = execFileSync(tmux, ["-S", sock, "capture-pane", "-p", "-t", "check"], { encoding: "utf8" });
    }
    if (!screen.includes("kiwi-ok")) problems.push(`the app's tmux ran a session that never showed kiwi-ok: ${JSON.stringify(screen.trim())}`);
  } catch (e) {
    problems.push(`the app's tmux didn't run a session: ${(e as Error).message}`);
  } finally {
    try {
      execFileSync(tmux, ["-S", sock, "kill-server"], { stdio: "ignore" });
    } catch {
      // The server already ended with its only session.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (!fs.existsSync(vt)) problems.push(`the app has no ${vt}`);
else {
  try {
    const { version, abi, screen } = probe(vt);
    if (abi !== KIWI_VT_ABI) problems.push(`the app's libkiwi-vt has kiwi-vt ABI ${abi}, not ${KIWI_VT_ABI}`);
    if (version !== GHOSTTY_VT_VERSION) problems.push(`the app's libkiwi-vt says it is ${version}, not ${GHOSTTY_VT_VERSION}`);
    if (!screen.includes("Hello, world!")) problems.push(`a terminal in the app's libkiwi-vt fed "Hello, world!" shows ${JSON.stringify(screen)}`);
  } catch (e) {
    problems.push(`the app's libkiwi-vt didn't load and run a terminal: ${(e as Error).message}`);
  }
}

if (problems.length) {
  for (const p of problems) console.error(`own-tools-check: ${p}`);
  process.exit(1);
}
console.log(`own-tools-check: the app's tmux ${TMUX_VERSION} runs a session and its libkiwi-vt (libghostty-vt ${GHOSTTY_VT_VERSION}) runs a terminal`);

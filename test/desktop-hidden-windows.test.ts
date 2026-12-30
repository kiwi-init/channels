import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";

type Node = { type: string; start: number; end: number } & Record<string, unknown>;

const SRC = join(import.meta.dir, "../desktop/src");
const CHILD_PROCESS = new Set(["child_process", "node:child_process"]);

const NO_WINDOWS_PROGRAM = [
  'host-eb.ts: spawn("/bin/sh")',
  'host-eb.ts: spawnSync("xdg-user-dir")',
  'host-el.ts: spawn("/bin/sh")',
  'legacy-keys.ts: execFile("dbus-send")',
  'menus-el.ts: execFile("dbus-send")',
  "open.ts: spawn passed on",
  'secret-service.ts: execFile("gdbus")',
  'secret-service.ts: execFile("gdbus")',
  'secret-service.ts: spawn("gdbus")',
  "secret-tool.ts: execFile(secretToolPath())",
  "signer.ts: execFile(cmd)",
  'updater.ts: spawn("/bin/sh")',
  "updater.ts: spawn(cmd)",
  "wallpaper-path.ts: execFile(cmd)",
];

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
const idName = (v: unknown): string | null => (isNode(v) && v.type === "Identifier" && typeof v["name"] === "string" ? v["name"] : null);

function hides(options: unknown): boolean {
  if (!isNode(options) || options.type !== "ObjectExpression" || !Array.isArray(options["properties"])) return false;
  const parts: unknown[] = options["properties"];
  const last = parts.findLast((p) => isNode(p) && (p.type === "SpreadElement" || idName(p["key"]) === "windowsHide"));
  return isNode(last) && last.type === "Property" && isNode(last["value"]) && last["value"]["value"] === true;
}

function shown(file: string, code: string): string[] {
  const { program, errors } = parseSync(file, code);
  if (errors.length) throw new Error(errors.map((e) => e.message).join("\n"));
  const starters = new Map<string, string>();
  for (const s of program.body) {
    if (s.type !== "ImportDeclaration" || !CHILD_PROCESS.has(s.source.value) || s.importKind === "type") continue;
    for (const sp of s.specifiers) {
      if (sp.type !== "ImportSpecifier") starters.set(sp.local.name, "child_process");
      else if (sp.importKind !== "type") starters.set(sp.local.name, sp.imported.type === "Identifier" ? sp.imported.name : sp.imported.value);
    }
  }
  const out: string[] = [];
  const visit = (n: Node, parent: Node | null, key: string): void => {
    if (n.type === "ImportDeclaration") return;
    const starter = starters.get(idName(n) ?? "");
    const asKey = parent !== null && !parent["computed"] && ((parent.type === "MemberExpression" && key === "property") || (parent.type === "Property" && key === "key"));
    if (starter && !asKey && parent?.type !== "TSTypeQuery") {
      const args: unknown[] = parent?.type === "CallExpression" && key === "callee" && Array.isArray(parent["arguments"]) ? parent["arguments"] : [];
      const cmd = args[0];
      if (!isNode(cmd)) out.push(`${file}: ${starter} passed on`);
      else if (!args.some(hides)) out.push(`${file}: ${starter}(${code.slice(cmd.start, cmd.end)})`);
    }
    for (const [k, v] of Object.entries(n)) {
      if (Array.isArray(v)) v.filter(isNode).forEach((c) => visit(c, n, k));
      else if (isNode(v)) visit(v, n, k);
    }
  };
  visit(program as unknown as Node, null, "");
  return out;
}

test("the check finds a start that shows a window, also under another name or with options that come later", () => {
  const code = [
    'import { execFile as start, spawn, type ChildProcess } from "node:child_process";',
    'import * as cp from "child_process";',
    'start("hidden", [], { ...more, windowsHide: true }, done);',
    'spawn("hidden", { windowsHide: true });',
    'start("no options");',
    'start("shown", [], { windowsHide: false });',
    'start("later", [], { windowsHide: true, ...more });',
    'cp.spawn("space", []);',
    "function open(launch = spawn) {}",
    "const kept: ChildProcess | null = null;",
  ].join("\n");
  expect(shown("a.ts", code)).toEqual(['a.ts: execFile("no options")', 'a.ts: execFile("shown")', 'a.ts: execFile("later")', "a.ts: child_process passed on", "a.ts: spawn passed on"]);
});

test("a program the app starts on Windows opens no terminal window (#3532)", () => {
  const files = [...new Glob("**/*.ts").scanSync(SRC)].map((file) => file.replaceAll("\\", "/"));
  const found = files.flatMap((file) => shown(file, readFileSync(join(SRC, file), "utf8")));
  expect(found.toSorted()).toEqual(NO_WINDOWS_PROGRAM.toSorted());
});

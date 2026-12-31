import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STYLES = join(import.meta.dir, "../ui/src/styles");
const SPACING = new Set([0, 1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64]);
const SPACING_DECL = /(?:^|[;{\s])((?:padding|margin)(?:-[a-z-]+)?|(?:row-|column-)?gap)\s*:\s*([^;}]+)/g;
const RADIUS_DECL = /border(?:-[a-z]+)*-radius\s*:\s*([^;}]+)/g;
const RADIUS_PX = /(?<![\w.-])(\d+(?:\.\d+)?)px/g;
const ALLOWED_ROUND = new Set(["999"]);

function sheets(): [string, string][] {
  return readdirSync(STYLES)
    .filter((f) => f.endsWith(".css") && f !== "tokens.css")
    .map((f): [string, string] => [f, readFileSync(join(STYLES, f), "utf8")]);
}

function offScale(css: string): string[] {
  const found: string[] = [];
  for (const decl of css.matchAll(SPACING_DECL)) {
    for (const px of (decl[2] ?? "").matchAll(/(?<![\w.])-?(\d+(?:\.\d+)?)px/g)) {
      if (!SPACING.has(Number(px[1]))) found.push(`${decl[1]}: ${decl[2]}`);
    }
  }
  return found;
}

function rawRadii(css: string): string[] {
  const found: string[] = [];
  for (const decl of css.matchAll(RADIUS_DECL)) {
    for (const px of (decl[1] ?? "").matchAll(RADIUS_PX)) if (!ALLOWED_ROUND.has(px[1] ?? "")) found.push(`border-radius: ${decl[1]}`);
  }
  return found;
}

describe("ui styles keep to the design scale", () => {
  test("spacing sits on the scale in DESIGN.md", () => {
    const wrong = sheets().flatMap(([f, css]) => offScale(css).map((v) => `${f}: ${v}`));
    expect(wrong).toEqual([]);
  });

  test("radii come from the tokens", () => {
    const wrong = sheets().flatMap(([f, css]) => rawRadii(css).map((v) => `${f}: ${v}`));
    expect(wrong).toEqual([]);
  });

  test("the checks catch a stray value", () => {
    expect(offScale(".a { padding: 13px 8px; }")).toEqual(["padding: 13px 8px"]);
    expect(offScale(".a { gap: 8px; margin: -8px 0 var(--gutter); }")).toEqual([]);
    expect(rawRadii(".a { border-radius: 7px; }")).toEqual(["border-radius: 7px"]);
    expect(rawRadii(".a { border-radius: var(--r-row); }")).toEqual([]);
  });
});

describe("the top bar's controls float", () => {
  const tokens = readFileSync(join(STYLES, "tokens.css"), "utf8");
  const shell = readFileSync(join(STYLES, "shell.css"), "utf8");
  const chat = readFileSync(join(STYLES, "chat.css"), "utf8");
  const rule = (css: string, selector: string): string => {
    const at = css.indexOf(`\n${selector} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };

  const root = tokens.slice(tokens.indexOf(":root {"), tokens.indexOf("\n}", tokens.indexOf(":root {")));
  const whole = (name: string): string => {
    const value = new RegExp(`\\n  --${name}: ([^;]+);`).exec(root)?.[1] ?? "";
    return value.replace(/var\(--([\w-]+)\)/g, (_, next: string) => whole(next));
  };
  const sides = (value: string): string[][] =>
    [...value.matchAll(/light-dark\(/g)].map((pair) => {
      const rest = value.slice(pair.index + pair[0].length);
      const args = [""];
      let depth = 0;
      for (const c of rest) {
        if (c === ")" && depth === 0) break;
        if (c === "(") depth++;
        if (c === ")") depth--;
        if (c === "," && depth === 0) args.push("");
        else args[args.length - 1] += c;
      }
      return args.map((arg) => arg.trim());
    });

  test("the float fill and its shadow have a light and a dark side", () => {
    for (const name of ["float", "shadow-float"]) {
      const pairs = sides(whole(name));
      expect([name, pairs.length > 0]).toEqual([name, true]);
      for (const pair of pairs) expect([name, pair.length, pair.every(Boolean)]).toEqual([name, 2, true]);
    }
  });

  test("the chrome is flat: a panel's close carries no float", () => {
    const body = rule(shell, ".panel-head > .icon-btn");
    expect(body).not.toBe("");
    expect(body).not.toContain("var(--float)");
    expect(body).not.toContain("var(--shadow-float)");
  });

  test("the composer floats frosted: bg-3 at 68% over an 18px blur, with the float's shadow", () => {
    const body = rule(chat, ".composer");
    expect(body).toContain("background: color-mix(in srgb, var(--bg-3) 68%, transparent)");
    expect(body).toContain("backdrop-filter: blur(18px)");
    expect(body).toContain("box-shadow: var(--shadow-float)");
  });
});

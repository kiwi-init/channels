import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";

export interface Sheet {
  file: string;
  css: string;
}

export function sheetsIn(dist: string): Sheet[] {
  return readdirSync(join(dist, "assets"))
    .filter((file) => file.endsWith(".css"))
    .map((file) => ({ file, css: readFileSync(join(dist, "assets", file), "utf8") }));
}

export async function missingStyles(page: Page, sheets: readonly Sheet[]): Promise<string[]> {
  const loaded = await page.evaluate(() => [...document.styleSheets].map((s) => s.href?.split("/").at(-1) ?? ""));
  return page.evaluate(
    (absent) => {
      const matches = (selector: string): boolean => {
        try {
          return document.querySelector(selector) !== null;
        } catch {
          // A selector this engine doesn't know styles nothing in it, so it can't be missed.
          return false;
        }
      };
      const used = (rules: CSSRuleList): string[] =>
        [...rules].flatMap((rule) => {
          if (rule instanceof CSSStyleRule) return matches(rule.selectorText.replace(/::[\w-]+(\([^)]*\))?/g, "")) ? [rule.selectorText] : [];
          if (rule instanceof CSSMediaRule) return matchMedia(rule.conditionText).matches ? used(rule.cssRules) : [];
          return rule instanceof CSSSupportsRule || rule instanceof CSSLayerBlockRule || rule instanceof CSSContainerRule ? used(rule.cssRules) : [];
        });
      return absent.flatMap(({ file, css }) => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        const rules = used(sheet.cssRules);
        return rules.length ? [`${file} isn't loaded, but ${rules.length} of its rules apply here: ${rules.slice(0, 6).join(" | ")}`] : [];
      });
    },
    sheets.filter(({ file }) => !loaded.includes(file)),
  );
}

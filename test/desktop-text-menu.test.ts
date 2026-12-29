import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { spellingLanguages, TEXT_MENU_LANGS, textMenu, textMenuLang, type TextMenuActs, type TextMenuLang, type TextMenuParams } from "../desktop/src/text-menu.ts";

const quiet: TextMenuActs = { replace: () => {}, learn: () => {} };
const nothing = { canCut: false, canCopy: false, canPaste: false, canSelectAll: false };
const everything = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true };
const field = (p: Partial<TextMenuParams> = {}): TextMenuParams => ({ isEditable: true, selectionText: "", misspelledWord: "", dictionarySuggestions: [], editFlags: nothing, ...p });
const shown = (p: TextMenuParams, lang: TextMenuLang = "en"): string[] => textMenu(p, lang, quiet).map((i) => i.label ?? "-");

describe("the menu of a text field", () => {
  test("a misspelled word brings its suggestions first, then the dictionary and the editing", () => {
    const p = field({ misspelledWord: "helo", dictionarySuggestions: ["hello", "help"], selectionText: "helo", editFlags: everything });
    expect(shown(p)).toEqual(["hello", "help", "-", "Add to dictionary", "-", "Cut", "Copy", "Paste", "-", "Select all"]);
  });

  test("a suggestion replaces the word, and the dictionary learns the word as it was typed", () => {
    const did: string[] = [];
    const items = textMenu(field({ misspelledWord: "helo", dictionarySuggestions: ["hello"] }), "en", { replace: (w) => did.push(`replace ${w}`), learn: (w) => did.push(`learn ${w}`) });
    for (const i of items) (i.click as (() => void) | undefined)?.();
    expect(did).toEqual(["replace hello", "learn helo"]);
  });

  test("a word without suggestions can still be added", () => {
    expect(shown(field({ misspelledWord: "zxqv" }))).toEqual(["Add to dictionary"]);
  });

  test("only what can be used is there", () => {
    expect(shown(field({ editFlags: { ...nothing, canPaste: true } }))).toEqual(["Paste"]);
    expect(shown(field({ editFlags: { ...nothing, canSelectAll: true, canPaste: true } }))).toEqual(["Paste", "-", "Select all"]);
    expect(shown(field())).toEqual([]);
  });

  test("the editing items are the system's own", () => {
    const roles = textMenu(field({ selectionText: "a", editFlags: everything }), "en", quiet).flatMap((i) => i.role ?? []);
    expect(roles).toEqual(["cut", "copy", "paste", "selectAll"]);
  });
});

describe("the menu outside a text field", () => {
  test("selected text can be copied, and nothing else", () => {
    expect(shown(field({ isEditable: false, selectionText: "some words", editFlags: everything }))).toEqual(["Copy"]);
  });

  test("without selected text there is no menu", () => {
    expect(shown(field({ isEditable: false, selectionText: " \n", editFlags: everything }))).toEqual([]);
  });
});

describe("the menu's words", () => {
  test("cover every language of the app", () => {
    const source = readFileSync(path.join(import.meta.dir, "../ui/src/i18n/i18n.ts"), "utf8");
    const listed = /export const LANGS = \[([^\]]+)\]/.exec(source)?.[1] ?? "";
    expect([...listed.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "")).toEqual([...TEXT_MENU_LANGS]);
  });

  test("follow the language the page shows", () => {
    const p = field({ misspelledWord: "x", selectionText: "x", editFlags: everything });
    expect(shown(p, "pt-BR")).toEqual(["Adicionar ao dicionário", "-", "Recortar", "Copiar", "Colar", "-", "Selecionar tudo"]);
    expect(new Set(TEXT_MENU_LANGS.map((l) => shown(p, l).join())).size).toBe(TEXT_MENU_LANGS.length);
  });

  test("a language the app doesn't have is refused", () => {
    expect(textMenuLang("ko")).toBe("ko");
    expect(textMenuLang("de")).toBeNull();
    expect(textMenuLang({ lang: "en" })).toBeNull();
  });
});

describe("the languages whose spelling is checked", () => {
  const available = ["en", "en-GB", "en-US", "ko", "pt", "pt-BR", "pt-PT", "sv"];

  test("are the system's and the app's, with English always there", () => {
    expect(spellingLanguages(["pt-BR", "pt", "en", "pt-BR"], available)).toEqual(["pt-BR", "en"]);
    expect(spellingLanguages(["c", "pt-BR"], available)).toEqual(["pt-BR", "en-US"]);
    expect(spellingLanguages(["en-GB", "en"], available)).toEqual(["en-GB"]);
    expect(spellingLanguages(["en-US", "ko"], available)).toEqual(["en-US", "ko"]);
  });

  test("a region without its own list takes the language's", () => {
    expect(spellingLanguages(["sv-FI"], available)).toEqual(["sv", "en-US"]);
  });

  test("Japanese and Chinese have no list, so English stays", () => {
    expect(spellingLanguages(["ja-JP", "zh-CN"], available)).toEqual(["en-US"]);
    expect(spellingLanguages(["ja"], [])).toEqual([]);
  });
});

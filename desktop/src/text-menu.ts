import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";

export const TEXT_MENU_LANGS = ["en", "pt-BR", "ja", "ko", "zh-CN"] as const;
export type TextMenuLang = (typeof TEXT_MENU_LANGS)[number];

type EditRole = "cut" | "copy" | "paste" | "selectAll";
type Words = Readonly<Record<EditRole | "learn", string>>;

const WORDS: Record<TextMenuLang, Words> = {
  en: { learn: "Add to dictionary", cut: "Cut", copy: "Copy", paste: "Paste", selectAll: "Select all" },
  "pt-BR": { learn: "Adicionar ao dicionário", cut: "Recortar", copy: "Copiar", paste: "Colar", selectAll: "Selecionar tudo" },
  ja: { learn: "辞書に追加", cut: "切り取り", copy: "コピー", paste: "貼り付け", selectAll: "すべて選択" },
  ko: { learn: "사전에 추가", cut: "잘라내기", copy: "복사", paste: "붙여넣기", selectAll: "모두 선택" },
  "zh-CN": { learn: "添加到词典", cut: "剪切", copy: "复制", paste: "粘贴", selectAll: "全选" },
};

export type TextMenuParams = Pick<ContextMenuParams, "isEditable" | "selectionText" | "misspelledWord" | "dictionarySuggestions"> & {
  editFlags: Pick<ContextMenuParams["editFlags"], "canCut" | "canCopy" | "canPaste" | "canSelectAll">;
};

export interface TextMenuActs {
  replace(word: string): void;
  learn(word: string): void;
}

export const textMenuLang = (v: unknown): TextMenuLang | null => TEXT_MENU_LANGS.find((l) => l === v) ?? null;

export function textMenu(p: TextMenuParams, lang: TextMenuLang, acts: TextMenuActs): MenuItemConstructorOptions[] {
  const words = WORDS[lang];
  const edit = (role: EditRole, usable: boolean): MenuItemConstructorOptions[] => (usable ? [{ role, label: words[role] }] : []);
  const copy = edit("copy", p.editFlags.canCopy && p.selectionText.trim() !== "");
  if (!p.isEditable) return copy;
  const wrong = p.misspelledWord;
  const groups: MenuItemConstructorOptions[][] = [
    wrong ? p.dictionarySuggestions.map((word) => ({ label: word, click: () => acts.replace(word) })) : [],
    wrong ? [{ label: words.learn, click: () => acts.learn(wrong) }] : [],
    [...edit("cut", p.editFlags.canCut), ...copy, ...edit("paste", p.editFlags.canPaste)],
    edit("selectAll", p.editFlags.canSelectAll),
  ];
  return groups.filter((g) => g.length > 0).flatMap((g, i) => (i ? [{ type: "separator" as const }, ...g] : g));
}

const baseOf = (tag: string): string => tag.split("-")[0] ?? tag;

export function spellingLanguages(wanted: readonly string[], available: readonly string[]): string[] {
  const known = (tag: string): string | undefined => available.find((a) => a.toLowerCase() === tag.toLowerCase());
  const found = new Set(wanted.flatMap((tag) => known(tag) ?? known(baseOf(tag)) ?? []));
  const regional = new Set([...found].filter((tag) => tag.includes("-")).map(baseOf));
  const chosen = [...found].filter((tag) => tag.includes("-") || !regional.has(tag));
  const english = known("en-US");
  return english && !chosen.some((tag) => baseOf(tag) === "en") ? [...chosen, english] : chosen;
}

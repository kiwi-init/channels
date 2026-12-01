const IDEOGRAPH = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const WORD = new RegExp(`[${IDEOGRAPH}]|\\p{Extended_Pictographic}|(?:(?![${IDEOGRAPH}])[\\p{L}\\p{N}\\p{M}])+`, "gu");

export type Segment = { text: string; hit: boolean };

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
export const words = (text: string) => [...text.matchAll(WORD)].flatMap((m) => (fold(m[0]) ? [{ word: m[0], folded: fold(m[0]), at: m.index }] : []));

export const longestPrefix = (folded: string, wanted: string[]) => wanted.filter((t) => folded.startsWith(t)).sort((a, b) => b.length - a.length)[0];

const prefixEnd = (word: string, term: string) => {
  let end = 0;
  let seen = 0;
  for (const ch of word) {
    const width = fold(ch).length;
    if (seen >= term.length && width > 0) break;
    seen += width;
    end += ch.length;
  }
  return end;
};

export function marks(text: string, wanted: string[]): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const { word, folded, at: start } of words(text)) {
    const term = longestPrefix(folded, wanted);
    if (!term) continue;
    const end = start + prefixEnd(word, term);
    if (start > at) out.push({ text: text.slice(at, start), hit: false });
    out.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}

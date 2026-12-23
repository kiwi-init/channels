export type ListNote = "split" | "refused";

export const LIST_NOTE_WORDS: Record<ListNote, string> = {
  split:
    "This computer got a devices list that does not continue the one it has, and kept its own. If you added or removed a device lately and this computer does not know it, run kiwi unpair here and pair it again. If not, there is nothing to do.",
  refused: "The relay refused this computer's devices list, because it holds a newer or different one. Your app may not reach this computer until the lists match; this computer keeps trying.",
};

export const readListNotes = (x: unknown): ListNote[] => (Array.isArray(x) ? x.filter((n): n is ListNote => n === "split" || n === "refused") : []);

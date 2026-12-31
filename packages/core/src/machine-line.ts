import { openWith, sealWith } from "./crypto.ts";
import { b64url, fromB64url } from "./bytes.ts";
import { mailboxId } from "./mailbox.ts";

export const LINE_FRAME_MAX = 256 * 1024;
const LINE_MESSAGE_MAX = 12 * 1024 * 1024;
const PIECE_CHARS = 40_000;
const ROW_SETS_KEPT = 8;

type Side = "app" | "machine";

const enc = new TextEncoder();

async function sideKey(secret: string, side: Side): Promise<string> {
  const ikm = await crypto.subtle.importKey("raw", fromB64url(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(`kiwi-machine-line\n${side}`) }, ikm, 256);
  return b64url(new Uint8Array(bits));
}

function pieces(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(text.length, i + PIECE_CHARS);
    if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

export type LineRead = { state: "message"; message: unknown } | { state: "more" } | { state: "broken" };

export class LineEnd {
  private sent = 0;
  private got = 0;
  private held = "";

  private constructor(
    private readonly id: string,
    private readonly mine: { side: Side; key: string },
    private readonly theirs: { side: Side; key: string },
  ) {}

  static async open(secret: string, side: Side): Promise<LineEnd> {
    const other: Side = side === "app" ? "machine" : "app";
    return new LineEnd(await mailboxId(secret), { side, key: await sideKey(secret, side) }, { side: other, key: await sideKey(secret, other) });
  }

  seal(message: unknown): Promise<string[]> {
    const parts = pieces(JSON.stringify(message));
    const first = this.sent;
    this.sent += parts.length;
    return Promise.all(parts.map((p, i) => sealWith(this.mine.key, `${i === parts.length - 1 ? "." : "+"}${p}`, this.ad(this.mine.side, first + i))));
  }

  async read(box: string): Promise<LineRead> {
    const plain = await openWith(this.theirs.key, box, this.ad(this.theirs.side, this.got));
    if (!plain || (plain[0] !== "." && plain[0] !== "+") || this.held.length + plain.length > LINE_MESSAGE_MAX) return { state: "broken" };
    this.got += 1;
    this.held += plain.slice(1);
    if (plain[0] === "+") return { state: "more" };
    const whole = this.held;
    this.held = "";
    try {
      return { state: "message", message: JSON.parse(whole) as unknown };
    } catch {
      // Sealed by the other end but not JSON: the line can't be trusted to go on.
      return { state: "broken" };
    }
  }

  private ad(side: Side, n: number): string {
    return `kiwi-machine-line\n${this.id}\n${side}\n${n}`;
  }
}

export class RowSets {
  private readonly kept = new Map<string, unknown[]>();

  whole(key: string, answer: Record<string, unknown>): Record<string, unknown> | null {
    const { skip, keep, rows, ...rest } = answer;
    if (!Array.isArray(rows)) return answer;
    if (typeof skip !== "number" || typeof keep !== "number") return null;
    const base = this.kept.get(key)?.slice(skip, skip + keep) ?? [];
    if (base.length !== keep) return null;
    const all = [...base, ...(rows as unknown[])];
    this.kept.delete(key);
    this.kept.set(key, all);
    const oldest = this.kept.keys().next().value;
    if (this.kept.size > ROW_SETS_KEPT && oldest !== undefined) this.kept.delete(oldest);
    return { ...rest, rows: all };
  }
}

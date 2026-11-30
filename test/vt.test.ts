import { describe, expect, test } from "bun:test";
import { ghosttyKey, KEY_COUNT, unshiftedCodepoint } from "../src/vt/keys.ts";
import { findVtLibrary } from "../src/own-tools.ts";
import { FLAG, openVt, type Frame } from "../src/vt/vt.ts";

const lib = findVtLibrary()?.path ?? null;
const ESC = "\x1b";

const row = (f: Frame, y: number): string =>
  f.lines
    .find((l) => l.y === y)!
    .cells.map((c) => (c.width === 0 ? "" : c.text || " "))
    .join("")
    .trimEnd();

const bytes = (s: string): number[] => [...new TextEncoder().encode(s)];

describe("the key table", () => {
  test("follows GhosttyKey's order, from Unidentified to Paste", () => {
    expect(KEY_COUNT).toBe(176);
    expect(ghosttyKey("Backquote")).toBe(1);
    expect(ghosttyKey("Digit0")).toBe(6);
    expect(ghosttyKey("KeyA")).toBe(20);
    expect(ghosttyKey("KeyZ")).toBe(45);
    expect(ghosttyKey("Enter")).toBe(58);
    expect(ghosttyKey("ArrowUp")).toBe(78);
    expect(ghosttyKey("Numpad0")).toBe(80);
    expect(ghosttyKey("NumpadPageDown")).toBe(119);
    expect(ghosttyKey("Escape")).toBe(120);
    expect(ghosttyKey("F1")).toBe(121);
    expect(ghosttyKey("F25")).toBe(145);
    expect(ghosttyKey("Paste")).toBe(175);
  });

  test("an unknown code is Unidentified, and letters and digits know their unshifted character", () => {
    expect(ghosttyKey("Hyper")).toBe(0);
    expect(String.fromCodePoint(unshiftedCodepoint("KeyQ"))).toBe("q");
    expect(String.fromCodePoint(unshiftedCodepoint("Digit7"))).toBe("7");
    expect(String.fromCodePoint(unshiftedCodepoint("Slash"))).toBe("/");
    expect(unshiftedCodepoint("ArrowLeft")).toBe(0);
  });
});

describe("finding libkiwi-vt", () => {
  test("openVt says how to get the library when it can't find one", () => {
    expect(() => openVt(10, 2, { library: "" })).toThrow(/scripts\/build-ghostty-vt\.ts|KIWI_GHOSTTY_VT/);
  });
});

describe.skipIf(!lib)("a Vt over libghostty-vt", () => {
  test("reads text, bold palette colours, 24-bit colours and the cursor", () => {
    const vt = openVt(40, 4);
    try {
      vt.write(`Hello, ${ESC}[1;32mworld${ESC}[0m!\r\n${ESC}[38;2;255;128;0morange${ESC}[0m`);
      const f = vt.frame()!;
      expect(f.full).toBe(true);
      expect([f.cols, f.rows, f.lines.length]).toEqual([40, 4, 4]);
      expect(row(f, 0)).toBe("Hello, world!");
      const w = f.lines[0]!.cells[7]!;
      expect(w.text).toBe("w");
      expect(w.flags & FLAG.bold).toBe(FLAG.bold);
      expect(w.fg).not.toBeNull();
      expect(f.lines[0]!.cells[0]!.fg).toBeNull();
      expect(f.lines[1]!.cells[0]!.fg).toBe(0xff8000);
      expect(f.cursor).toEqual({ x: 6, y: 1, style: "block", blinking: false });
    } finally {
      vt.close();
    }
  });

  test("a wide character takes two columns, its second one empty", () => {
    const vt = openVt(20, 2);
    try {
      vt.write("a日本🙂b");
      const cells = vt.frame()!.lines[0]!.cells;
      expect(cells.slice(0, 8).map((c) => [c.text, c.width])).toEqual([
        ["a", 1],
        ["日", 2],
        ["", 0],
        ["本", 2],
        ["", 0],
        ["🙂", 2],
        ["", 0],
        ["b", 1],
      ]);
    } finally {
      vt.close();
    }
  });

  test("after a full frame, only the rows that changed (and the one the cursor left) come back, and nothing when nothing changed", () => {
    const vt = openVt(20, 5);
    try {
      vt.write("one\r\ntwo\r\nthree");
      vt.frame();
      expect(vt.frame()).toBeNull();
      vt.write(`${ESC}[2;1Hzwei`);
      const f = vt.frame()!;
      expect(f.full).toBe(false);
      expect(f.lines.map((l) => l.y)).toEqual([1, 2]);
      expect(row(f, 1)).toBe("zwei");
      expect(vt.fullFrame().lines).toHaveLength(5);
    } finally {
      vt.close();
    }
  });

  test("a resize redraws everything and reflows a wrapped line", () => {
    const vt = openVt(10, 4);
    try {
      vt.write("abcdefghijklmno");
      expect(row(vt.frame()!, 1)).toBe("klmno");
      vt.resize(20, 4);
      const f = vt.frame()!;
      expect(f.full).toBe(true);
      expect([f.cols, f.rows]).toEqual([20, 4]);
      expect(row(f, 0)).toBe("abcdefghijklmno");
    } finally {
      vt.close();
    }
  });

  test("the alternate screen hides the main one until the program leaves it", () => {
    const vt = openVt(20, 3);
    try {
      vt.write("shell prompt $");
      vt.write(`${ESC}[?1049h${ESC}[H full-screen app`);
      expect(row(vt.fullFrame(), 0)).toBe(" full-screen app");
      vt.write(`${ESC}[?1049l`);
      expect(row(vt.fullFrame(), 0)).toBe("shell prompt $");
    } finally {
      vt.close();
    }
  });

  test("text gives the plain screen, styled gives sequences that redraw it, and the title is the program's", () => {
    const vt = openVt(30, 3);
    try {
      vt.write(`${ESC}]2;Claude Code${ESC}\\${ESC}[1mbold${ESC}[0m plain`);
      expect(vt.text()).toBe("bold plain");
      expect(vt.styled()).toContain(`${ESC}[0m`);
      const copy = openVt(30, 3);
      try {
        copy.write(vt.styled());
        expect(copy.text()).toBe("bold plain");
        expect(copy.fullFrame().lines[0]!.cells[0]!.flags & FLAG.bold).toBe(FLAG.bold);
      } finally {
        copy.close();
      }
      expect(vt.title()).toBe("Claude Code");
    } finally {
      vt.close();
    }
  });

  test("scrollback keeps what scrolled off, and the viewport scrolls through it and back", () => {
    const vt = openVt(20, 3, { scrollback: 100 });
    try {
      for (let i = 0; i < 10; i++) vt.write(`line ${i}\r\n`);
      expect(vt.scrollbar()).toEqual({ total: 11, offset: 8, len: 3 });
      vt.scroll(-4);
      expect(vt.scrollbar().offset).toBe(4);
      expect(row(vt.fullFrame(), 0)).toBe("line 4");
      vt.scroll("top");
      expect(row(vt.fullFrame(), 0)).toBe("line 0");
      vt.scroll("bottom");
      expect(vt.scrollbar().offset).toBe(8);
    } finally {
      vt.close();
    }
  });

  test("keys come out as the program's modes ask", () => {
    const vt = openVt(20, 3);
    try {
      expect([...vt.key({ code: "KeyA", text: "a" })]).toEqual(bytes("a"));
      expect([...vt.key({ code: "KeyA", text: "A", shift: true })]).toEqual(bytes("A"));
      expect([...vt.key({ code: "KeyC", ctrl: true })]).toEqual([3]);
      expect([...vt.key({ code: "KeyB", text: "b", alt: true })]).toEqual(bytes(`${ESC}b`));
      expect([...vt.key({ code: "Enter" })]).toEqual([13]);
      expect([...vt.key({ code: "Backspace" })]).toEqual([127]);
      expect([...vt.key({ code: "Escape" })]).toEqual([27]);
      expect([...vt.key({ code: "ArrowUp" })]).toEqual(bytes(`${ESC}[A`));
      vt.write(`${ESC}[?1h`);
      expect([...vt.key({ code: "ArrowUp" })]).toEqual(bytes(`${ESC}OA`));
      expect([...vt.key({ code: "KeyA", text: "a", action: "release" })]).toEqual([]);
    } finally {
      vt.close();
    }
  });

  test("bad sizes are refused, and a closed Vt says so instead of touching freed memory", () => {
    expect(() => openVt(0, 10)).toThrow(RangeError);
    expect(() => openVt(10, 70_000)).toThrow(RangeError);
    const vt = openVt(10, 2);
    expect(() => vt.resize(10.5, 2)).toThrow(RangeError);
    vt.close();
    vt.close();
    expect(() => vt.write("x")).toThrow(/closed/);
    expect(() => vt.frame()).toThrow(/closed/);
  });

  test("a full 200 by 50 screen of styled text reads in under 100 ms, even on a slow runner", () => {
    const vt = openVt(200, 50);
    try {
      let screen = "";
      for (let r = 0; r < 50; r++) {
        for (let c = 0; c < 200; c++) screen += `${ESC}[3${c % 8}m${String.fromCharCode(33 + ((r * 7 + c) % 90))}`;
        if (r < 49) screen += "\r\n";
      }
      vt.write(screen);
      vt.fullFrame();
      vt.write(screen);
      const t0 = performance.now();
      const f = vt.fullFrame();
      const ms = performance.now() - t0;
      expect(f.lines).toHaveLength(50);
      expect(ms).toBeLessThan(100);
    } finally {
      vt.close();
    }
  });
});

describe.skipIf(!lib)("the mouse, as the program asked for it", () => {
  const text = (b: Uint8Array): string => new TextDecoder().decode(b);

  test("a program that asked for nothing gets nothing, and the panel is told so", () => {
    const vt = openVt(80, 24);
    try {
      expect(vt.mouseTracking()).toBe(false);
      expect(vt.mouse({ action: "press", button: "left", x: 4, y: 2 }).length).toBe(0);
    } finally {
      vt.close();
    }
  });

  test("clicks, releases and the wheel in SGR format, at the cell they happened in", () => {
    const vt = openVt(80, 24);
    try {
      vt.write(`${ESC}[?1000h${ESC}[?1006h`);
      expect(vt.mouseTracking()).toBe(true);
      expect(text(vt.mouse({ action: "press", button: "left", x: 4.6, y: 2.1 }))).toBe(`${ESC}[<0;5;3M`);
      expect(text(vt.mouse({ action: "release", button: "left", x: 4.6, y: 2.1 }))).toBe(`${ESC}[<0;5;3m`);
      expect(text(vt.mouse({ action: "press", button: "right", x: 0, y: 0, ctrl: true }))).toBe(`${ESC}[<18;1;1M`);
      expect(text(vt.mouse({ action: "press", button: "wheelUp", x: 9, y: 9 }))).toBe(`${ESC}[<64;10;10M`);
      expect(text(vt.mouse({ action: "press", button: "wheelDown", x: 9, y: 9 }))).toBe(`${ESC}[<65;10;10M`);
    } finally {
      vt.close();
    }
  });

  test("motion is sent only when the program asked for drags (1002) or every move (1003), once per cell", () => {
    const vt = openVt(80, 24);
    try {
      vt.write(`${ESC}[?1000h${ESC}[?1006h`);
      expect(vt.mouse({ action: "motion", x: 3, y: 3, held: true }).length).toBe(0);
      vt.write(`${ESC}[?1002h`);
      expect(text(vt.mouse({ action: "motion", button: "left", x: 3, y: 3, held: true }))).toBe(`${ESC}[<32;4;4M`);
      expect(vt.mouse({ action: "motion", button: "left", x: 3.5, y: 3.5, held: true }).length).toBe(0);
      expect(vt.mouse({ action: "motion", x: 5, y: 5 }).length).toBe(0);
      vt.write(`${ESC}[?1003h`);
      expect(text(vt.mouse({ action: "motion", x: 6, y: 5 }))).toBe(`${ESC}[<35;7;6M`);
    } finally {
      vt.close();
    }
  });

  test("without SGR the old X10 encoding, and a position past the edge stays on the screen", () => {
    const vt = openVt(80, 24);
    try {
      vt.write(`${ESC}[?1000h`);
      expect([...vt.mouse({ action: "press", button: "left", x: 4, y: 2 })]).toEqual([0x1b, 0x5b, 0x4d, 32, 32 + 5, 32 + 3]);
      vt.write(`${ESC}[?1006h`);
      expect(text(vt.mouse({ action: "press", button: "left", x: 500, y: 500 }))).toBe(`${ESC}[<0;80;24M`);
    } finally {
      vt.close();
    }
  });
});

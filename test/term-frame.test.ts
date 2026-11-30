import { describe, expect, test } from "bun:test";
import { encodeFrame, lineText, readTermKey, readTermMouse, spanCells, TERM_FLAG, termSide, type TermCell, type TermScreen } from "@kiwi/core/term-frame.ts";
import { hexKeys } from "../src/own-tmux/views.ts";

const cell = (text: string, over: Partial<TermCell> = {}): TermCell => ({ text, width: 1, fg: null, bg: null, flags: 0, ...over });

const screen = (cells: TermCell[]): TermScreen => ({ cols: cells.length, rows: 1, full: true, fg: 0xffffff, bg: 0, cursor: { x: 0, y: 0, style: "block", blinking: false }, lines: [{ y: 0, cells }] });

describe("terminal frames on the wire", () => {
  test("cells sharing a style become one span, as a string when every cell is one narrow unit", () => {
    const red = { fg: 0xff0000, flags: TERM_FLAG.bold };
    const f = encodeFrame(screen([cell("o"), cell("k"), cell(""), cell("e", red), cell("r", red)]));
    expect(f.lines[0]!.spans).toEqual([
      [null, null, 0, "ok "],
      [0xff0000, null, TERM_FLAG.bold, "er"],
    ]);
    expect(lineText(f.lines[0]!)).toBe("ok er");
  });

  test('a wide character takes two columns: its span lists cells, the covered one as ""', () => {
    const f = encodeFrame(screen([cell("a"), cell("中", { width: 2, bg: 7 }), cell("", { width: 0 }), cell("b", { bg: 7 })]));
    expect(f.lines[0]!.spans).toEqual([
      [null, null, 0, "a"],
      [null, 7, 0, ["中", "", "b"]],
    ]);
    expect(f.lines[0]!.spans.flatMap(spanCells)).toEqual(["a", "中", "", "b"]);
  });

  test("an emoji or a cluster stays one cell, so columns never drift", () => {
    const f = encodeFrame(screen([cell("👍🏽", { width: 2 }), cell("", { width: 0 }), cell("é"), cell("x")]));
    expect(f.lines[0]!.spans.flatMap(spanCells)).toEqual(["👍🏽", "", "é", "x"]);
  });

  test("a frame carries its title only when it's given", () => {
    expect(encodeFrame(screen([cell("a")])).title).toBeUndefined();
    expect(encodeFrame(screen([cell("a")]), "vim").title).toBe("vim");
  });
});

describe("keys from the page", () => {
  test("a key is a KeyboardEvent.code, with its text and modifiers", () => {
    expect(readTermKey({ code: "KeyA", text: "a", ctrl: true })).toEqual({ code: "KeyA", text: "a", shift: false, ctrl: true, alt: false, meta: false, action: "press" });
    expect(readTermKey({ code: "ArrowUp", action: "repeat" })).toMatchObject({ code: "ArrowUp", action: "repeat" });
  });

  test("anything else is refused", () => {
    expect(readTermKey(null)).toBeNull();
    expect(readTermKey({ code: "Key A" })).toBeNull();
    expect(readTermKey({ code: "KeyA", text: "x".repeat(65) })).toBeNull();
    expect(readTermKey({ code: 3 })).toBeNull();
  });

  test("a mouse event is an action, a button and a cell; anything else is refused", () => {
    expect(readTermMouse({ action: "press", button: "left", x: 3.5, y: 2, ctrl: true })).toEqual({
      action: "press",
      button: "left",
      x: 3.5,
      y: 2,
      held: false,
      shift: false,
      ctrl: true,
      alt: false,
      meta: false,
    });
    expect(readTermMouse({ action: "motion", x: 1, y: 1, held: true })).toMatchObject({ action: "motion", held: true });
    expect(readTermMouse({ action: "press", x: 1, y: 1 })).toBeNull();
    expect(readTermMouse({ action: "press", button: "fourth", x: 1, y: 1 })).toBeNull();
    expect(readTermMouse({ action: "click", button: "left", x: 1, y: 1 })).toBeNull();
    expect(readTermMouse({ action: "press", button: "left", x: -1, y: 1 })).toBeNull();
    expect(readTermMouse({ action: "press", button: "left", x: Number.NaN, y: 1 })).toBeNull();
  });

  test("a side is a whole number from 1 to 1000", () => {
    expect([termSide(80), termSide(0), termSide(1001), termSide(2.5), termSide("80")]).toEqual([80, 0, 0, 0, 0]);
  });

  test("bytes reach tmux as hex, in commands of at most 512 bytes", () => {
    expect(hexKeys("%3", new Uint8Array([0x1b, 0x5b, 0x41]))).toEqual([["send-keys", "-t", "%3", "-H", "1b", "5b", "41"]]);
    const big = hexKeys("%3", new Uint8Array(1100));
    expect(big.map((c) => c.length - 4)).toEqual([512, 512, 76]);
  });
});

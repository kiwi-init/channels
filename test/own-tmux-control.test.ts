import { describe, expect, test } from "bun:test";
import { layoutPanes, listedPane, parseControl, PANE_FORMAT, seedBytes, tmuxCommand, tmuxQuote, type PaneLook } from "../src/own-tmux/control.ts";

const enc = new TextEncoder();
const parse = (s: string) => parseControl(enc.encode(s));

const look = (over: Partial<PaneLook> = {}): PaneLook => ({
  cols: 80,
  rows: 3,
  cursorX: 4,
  cursorY: 1,
  cursorShown: true,
  alternate: false,
  appCursor: false,
  appKeypad: false,
  title: "",
  ...over,
});

describe("tmux control mode lines", () => {
  test("%output unescapes octal bytes and keeps UTF-8 as it came", () => {
    const e = parse("%output %12 hi\\033[1mé\\015\\012\\134");
    expect(e).toEqual({ kind: "output", pane: "%12", data: enc.encode("hi\x1b[1mé\r\n\\") });
  });

  test("%extended-output carries its data after ' : '", () => {
    expect(parse("%extended-output %3 1234 : ok\\012")).toEqual({ kind: "output", pane: "%3", data: enc.encode("ok\n") });
  });

  test("a malformed %output is just a line", () => {
    expect(parse("%output nope data").kind).toBe("line");
    expect(parse("%output %4").kind).toBe("line");
  });

  test("command guards say their number and whether this client sent them", () => {
    expect(parse("%begin 1796052235 320 0")).toEqual({ kind: "begin", number: 320, mine: false });
    expect(parse("%end 1796052235 322 1")).toEqual({ kind: "end", number: 322, mine: true });
    expect(parse("%error 1796052238 329 1")).toEqual({ kind: "error", number: 329, mine: true });
  });

  test("windows come and go, linked to this session or not", () => {
    expect(parse("%window-add @1")).toEqual({ kind: "window-add", window: "@1" });
    expect(parse("%unlinked-window-add @7")).toEqual({ kind: "window-add", window: "@7" });
    expect(parse("%window-close @1")).toEqual({ kind: "window-close", window: "@1" });
    expect(parse("%unlinked-window-close @2")).toEqual({ kind: "window-close", window: "@2" });
  });

  test("%layout-change names every pane with its size, split or not", () => {
    expect(parse("%layout-change @1 a21e,70x20,0,0,1 a21e,70x20,0,0,1 *")).toEqual({ kind: "layout", window: "@1", panes: [{ pane: "%1", cols: 70, rows: 20 }] });
    expect(layoutPanes("1b2c,161x40,0,0{80x40,0,0,4,80x40,81,0[80x20,81,0,5,80x19,81,21,6]}")).toEqual([
      { pane: "%4", cols: 80, rows: 40 },
      { pane: "%5", cols: 80, rows: 20 },
      { pane: "%6", cols: 80, rows: 19 },
    ]);
  });

  test("%exit, with or without a reason", () => {
    expect(parse("%exit")).toEqual({ kind: "exit", reason: "" });
    expect(parse("%exit server exited")).toEqual({ kind: "exit", reason: "server exited" });
  });
});

describe("tmux commands Kiwi sends", () => {
  test('every argument is double-quoted, with \\, " and $ escaped', () => {
    expect(tmuxQuote(`a "b" $HOME \\ ; #{pane_id}`)).toBe(`"a \\"b\\" \\$HOME \\\\ ; #{pane_id}"`);
    expect(tmuxCommand(["send-keys", "-t", "%1", "-l", "x'y"])).toBe(`"send-keys" "-t" "%1" "-l" "x'y"`);
  });

  test("a newline can't ride in an argument: it would end the command", () => {
    expect(() => tmuxQuote("a\nkill-server")).toThrow(/newline/);
    expect(() => tmuxQuote("a\rb")).toThrow(/newline/);
  });
});

describe("a pane's look", () => {
  test("reads the list-panes format back, titles with tabs included", () => {
    const line = ["%3", "@2", "100", "30", "5", "7", "1", "1", "0", "1", "0", "a\ttitle"].join("\t");
    expect(PANE_FORMAT.split("\t")).toHaveLength(12);
    expect(listedPane(line)).toEqual({
      pane: "%3",
      window: "@2",
      cols: 100,
      rows: 30,
      cursorX: 5,
      cursorY: 7,
      cursorShown: true,
      alternate: true,
      appCursor: false,
      appKeypad: true,
      dead: false,
      title: "a\ttitle",
    });
    expect(listedPane("garbage")).toBeNull();
  });

  test("seeds a screen line by line, then puts the cursor and modes back", () => {
    const bytes = seedBytes(look({ cursorShown: false, appCursor: true, appKeypad: true, title: "vim\x07x" }), ["one", "two", "three"]);
    expect(bytes).toBe("one\r\ntwo\r\nthree\x1b[0m\x1b[2;5H\x1b[?25l\x1b[?1h\x1b=\x1b]2;vimx\x1b\\");
  });

  test("on the alternate screen, the main one goes first, then the switch", () => {
    const bytes = seedBytes(look({ alternate: true }), ["alt"], ["main"]);
    expect(bytes).toBe("main\x1b[0m\x1b[?1049h\x1b[H\x1b[2Jalt\x1b[0m\x1b[2;5H");
  });
});

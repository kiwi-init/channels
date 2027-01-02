import type { Pointer } from "bun:ffi";

const GWL_STYLE = -16;
const WS_MAXIMIZEBOX = 0x10000n;
const WS_MINIMIZEBOX = 0x20000n;
const WS_SYSMENU = 0x80000n;
const SWP_NOSIZE = 0x1;
const SWP_NOMOVE = 0x2;
const SWP_NOZORDER = 0x4;
const SWP_NOACTIVATE = 0x10;
const SWP_FRAMECHANGED = 0x20;

async function user32() {
  const { dlopen } = await import("bun:ffi");
  return dlopen("user32.dll", {
    GetWindowLongPtrW: { args: ["ptr", "i32"], returns: "i64" },
    SetWindowLongPtrW: { args: ["ptr", "i32", "i64"], returns: "i64" },
    SetWindowPos: { args: ["ptr", "ptr", "i32", "i32", "i32", "i32", "u32"], returns: "i32" },
    SetMenu: { args: ["ptr", "ptr"], returns: "i32" },
  }).symbols;
}

export const withWindowBoxes = (style: bigint): bigint => style | WS_MAXIMIZEBOX | WS_MINIMIZEBOX | WS_SYSMENU;

export async function keepWindowBoxes(win: Pointer): Promise<void> {
  const api = await user32();
  api.SetWindowLongPtrW(win, GWL_STYLE, withWindowBoxes(BigInt(api.GetWindowLongPtrW(win, GWL_STYLE))));
  if (api.SetWindowPos(win, null, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED) === 0) throw new Error("Windows refused the window's styles");
}

export async function dropMenuBar(win: Pointer): Promise<void> {
  if ((await user32()).SetMenu(win, null) === 0) throw new Error("Windows kept the menu bar on the window");
}

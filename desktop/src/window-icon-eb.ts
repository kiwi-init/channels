import type { Pointer } from "bun:ffi";

const IMAGE_ICON = 1;
const LR_LOADFROMFILE = 0x10;
const WM_SETICON = 0x80;
const KINDS = [
  { wParam: 0n, width: 49, height: 50 },
  { wParam: 1n, width: 11, height: 12 },
];

const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

export async function showIcon(win: Pointer, file: string, appId: string): Promise<void> {
  const { dlopen } = await import("bun:ffi");
  const shell32 = dlopen("shell32.dll", { SetCurrentProcessExplicitAppUserModelID: { args: ["ptr"], returns: "i32" } }).symbols;
  const user32 = dlopen("user32.dll", {
    GetDpiForWindow: { args: ["ptr"], returns: "u32" },
    GetSystemMetricsForDpi: { args: ["i32", "u32"], returns: "i32" },
    LoadImageW: { args: ["ptr", "ptr", "u32", "i32", "i32", "u32"], returns: "u64" },
    PostMessageW: { args: ["ptr", "u32", "u64", "u64"], returns: "i32" },
  }).symbols;
  const named = shell32.SetCurrentProcessExplicitAppUserModelID(wide(appId));
  if (named !== 0) throw new Error(`Windows refused the taskbar identity ${appId}: 0x${(named >>> 0).toString(16)}`);
  const dpi = user32.GetDpiForWindow(win) || 96;
  for (const { wParam, width, height } of KINDS) {
    const icon = user32.LoadImageW(null, wide(file), IMAGE_ICON, user32.GetSystemMetricsForDpi(width, dpi), user32.GetSystemMetricsForDpi(height, dpi), LR_LOADFROMFILE);
    if (!icon) throw new Error(`Windows couldn't read the window's icon from ${file}`);
    if (user32.PostMessageW(win, WM_SETICON, wParam, icon) === 0) throw new Error("Windows refused the window's icon");
  }
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TopWindow {
  pid: number;
  title: string;
  visible: boolean;
  minimized: boolean;
  cloaked: boolean;
  box: Box;
  screen: Box | null;
}

const SMALLEST = 200;
const GW_HWNDNEXT = 2;
const DWMWA_CLOAKED = 14;
const MONITOR_DEFAULTTONULL = 0;
const MONITORINFO_BYTES = 40;
const MOST_WINDOWS = 10_000;

const width = (b: Box): number => Math.max(0, b.right - b.left);
const height = (b: Box): number => Math.max(0, b.bottom - b.top);

function shareOnScreen(w: TopWindow): number {
  if (!w.screen) return 0;
  const seen = {
    left: Math.max(w.box.left, w.screen.left),
    top: Math.max(w.box.top, w.screen.top),
    right: Math.min(w.box.right, w.screen.right),
    bottom: Math.min(w.box.bottom, w.screen.bottom),
  };
  return (width(seen) * height(seen)) / (width(w.box) * height(w.box));
}

export function whyUnseen(w: TopWindow): string | null {
  if (!w.visible) return "hidden";
  if (w.minimized) return "minimized";
  if (w.cloaked) return "cloaked by Windows";
  if (width(w.box) < SMALLEST || height(w.box) < SMALLEST) return `only ${width(w.box)}x${height(w.box)}`;
  if (shareOnScreen(w) < 0.5) return "mostly off the screen";
  return null;
}

export const describeWindow = (w: TopWindow): string => `'${w.title}' pid ${w.pid} at ${w.box.left},${w.box.top} ${width(w.box)}x${height(w.box)}: ${whyUnseen(w) ?? "on the screen"}`;

const belongsTo = (title: string, app: string): boolean => {
  const page = title.replace(/^\(\d+\) /, "");
  return page === app || page.endsWith(` · ${app}`);
};

export const shownWindow = (windows: TopWindow[], app: string): TopWindow | null => windows.find((w) => belongsTo(w.title, app) && whyUnseen(w) === null) ?? null;

async function openWindowsApi(): Promise<(pid: number) => TopWindow[]> {
  const { dlopen } = await import("bun:ffi");
  const user32 = dlopen("user32.dll", {
    GetTopWindow: { args: ["u64"], returns: "u64" },
    GetWindow: { args: ["u64", "u32"], returns: "u64" },
    GetWindowThreadProcessId: { args: ["u64", "ptr"], returns: "u32" },
    GetWindowTextW: { args: ["u64", "ptr", "i32"], returns: "i32" },
    IsWindowVisible: { args: ["u64"], returns: "i32" },
    IsIconic: { args: ["u64"], returns: "i32" },
    GetWindowRect: { args: ["u64", "ptr"], returns: "i32" },
    MonitorFromWindow: { args: ["u64", "u32"], returns: "u64" },
    GetMonitorInfoW: { args: ["u64", "ptr"], returns: "i32" },
  }).symbols;
  const dwmapi = dlopen("dwmapi.dll", { DwmGetWindowAttribute: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" } }).symbols;
  const boxAt = (ints: Int32Array, at: number): Box => ({ left: ints[at] ?? 0, top: ints[at + 1] ?? 0, right: ints[at + 2] ?? 0, bottom: ints[at + 3] ?? 0 });

  const read = (hwnd: bigint, pid: number): TopWindow => {
    const text = new Uint16Array(256);
    const length = user32.GetWindowTextW(hwnd, text, text.length);
    const box = new Int32Array(4);
    user32.GetWindowRect(hwnd, box);
    const cloaked = new Uint32Array(1);
    dwmapi.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloaked, cloaked.byteLength);
    const monitor = user32.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL);
    const info = new Int32Array(MONITORINFO_BYTES / 4);
    info[0] = MONITORINFO_BYTES;
    const onMonitor = monitor !== 0n && user32.GetMonitorInfoW(monitor, info) !== 0;
    return {
      pid,
      title: String.fromCharCode(...text.subarray(0, length)),
      visible: user32.IsWindowVisible(hwnd) !== 0,
      minimized: user32.IsIconic(hwnd) !== 0,
      cloaked: cloaked[0] !== 0,
      box: boxAt(box, 0),
      screen: onMonitor ? boxAt(info, 5) : null,
    };
  };

  return (pid) => {
    const found: TopWindow[] = [];
    const owner = new Uint32Array(1);
    let hwnd = user32.GetTopWindow(0n);
    for (let i = 0; hwnd !== 0n && i < MOST_WINDOWS; i++) {
      user32.GetWindowThreadProcessId(hwnd, owner);
      if (owner[0] === pid) found.push(read(hwnd, pid));
      hwnd = user32.GetWindow(hwnd, GW_HWNDNEXT);
    }
    return found;
  };
}

export async function waitForShownWindow(pid: number, app: string, ms: number): Promise<{ shown: TopWindow | null; windows: TopWindow[] }> {
  const windowsOf = await openWindowsApi();
  const end = performance.now() + ms;
  for (;;) {
    const windows = windowsOf(pid);
    const shown = shownWindow(windows, app);
    if (shown || performance.now() > end) return { shown, windows };
    await Bun.sleep(250);
  }
}

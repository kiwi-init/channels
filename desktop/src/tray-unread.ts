const ALERT = "#ff6259";

export function unreadLabel(count: number): string | null {
  if (!Number.isFinite(count) || count < 1) return null;
  return count > 9 ? "9+" : String(Math.trunc(count));
}

export function trayTitle(count: number): string {
  const label = unreadLabel(count);
  return label === null ? "Channels" : `Channels · ${Math.trunc(count)} unread`;
}

export function unreadFile(label: string): string {
  return `channels-tray-unread-${label === "9+" ? "many" : label}-symbolic.svg`;
}

export function unreadSvg(base: string, label: string): string {
  const open = base.indexOf(">", base.indexOf("<svg"));
  const close = base.lastIndexOf("</svg>");
  if (open < 0 || close < open) throw new Error("the tray icon isn't an SVG");
  const inner = base.slice(open + 1, close);
  const size = label.length > 1 ? 30 : 38;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">',
    '<defs><mask id="unread-cut"><rect width="96" height="96" fill="#fff"/><circle cx="70" cy="26" r="30" fill="#000"/></mask></defs>',
    `<g mask="url(#unread-cut)">${inner}</g>`,
    `<circle cx="70" cy="26" r="25" fill="${ALERT}"/>`,
    `<text x="70" y="${Math.round(26 + size * 0.35)}" fill="#fff" font-family="sans-serif" font-size="${size}" font-weight="700" text-anchor="middle">${label}</text>`,
    "</svg>",
  ].join("");
}

export function tintTray(bgra: Uint8Array, width: number, height: number, light: boolean, unread: boolean): Uint8Array {
  const out = new Uint8Array(bgra.length);
  const shade = light ? 255 : 0;
  const scale = width / 96;
  const [r, g, b] = [0xff, 0x62, 0x59];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const d = Math.hypot(x + 0.5 - 70 * scale, y + 0.5 - 26 * scale);
      if (unread && d <= 25 * scale) out.set([b, g, r, 255], i);
      else if (unread && d <= 30 * scale) out.set([0, 0, 0, 0], i);
      else out.set([shade, shade, shade, bgra[i + 3] ?? 0], i);
    }
  return out;
}

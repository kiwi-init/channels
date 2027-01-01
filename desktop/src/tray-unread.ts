export function unreadLabel(count: number): string | null {
  if (!Number.isFinite(count) || count < 1) return null;
  return count > 9 ? "9+" : String(Math.trunc(count));
}

export function trayTitle(count: number): string {
  const label = unreadLabel(count);
  return label === null ? "Channels" : `Channels · ${Math.trunc(count)} unread`;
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

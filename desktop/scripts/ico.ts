export function icoOf(pngs: { size: number; data: Uint8Array }[]): Uint8Array {
  const head = 6 + 16 * pngs.length;
  const out = new Uint8Array(head + pngs.reduce((n, p) => n + p.data.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, pngs.length, true);
  let at = head;
  pngs.forEach((p, i) => {
    const e = 6 + 16 * i;
    out[e] = p.size >= 256 ? 0 : p.size;
    out[e + 1] = p.size >= 256 ? 0 : p.size;
    view.setUint16(e + 4, 1, true);
    view.setUint16(e + 6, 32, true);
    view.setUint32(e + 8, p.data.length, true);
    view.setUint32(e + 12, at, true);
    out.set(p.data, at);
    at += p.data.length;
  });
  return out;
}

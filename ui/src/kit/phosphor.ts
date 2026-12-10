export type Glyph = { readonly d: string }

export function glyphOfSvg(svg: string): Glyph {
  return { d: [...svg.matchAll(/<path[^>]* d="([^"]+)"/g)].map(([, d]) => d).join("") }
}

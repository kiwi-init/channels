import { glyphOfSvg } from "./src/kit/phosphor.ts"

export const PHOSPHOR_LIGHT = /@phosphor-icons\/core\/(?:assets\/)?light\/[\w-]+-light\.svg$/

export const glyphModule = (svg: string): string => `export default ${JSON.stringify(glyphOfSvg(svg))}`

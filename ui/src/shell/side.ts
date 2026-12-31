import { mod } from "~/kit/keys"

export const isSideKey = (e: KeyboardEvent): boolean => e.key === "\\" && mod(e) && !e.altKey && !e.shiftKey

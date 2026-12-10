import { createContext, useContext } from "react"

export type Look = "faces" | "logos"

export const LookContext = createContext<Look>("faces")

export const useLook = (): Look => useContext(LookContext)

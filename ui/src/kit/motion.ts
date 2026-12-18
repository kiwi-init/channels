export const motionOk = (): boolean => document.documentElement.dataset.motion !== "reduced" && !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches)

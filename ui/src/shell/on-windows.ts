export const onWindows = (): boolean => typeof document !== "undefined" && document.documentElement.dataset["os"] === "windows"

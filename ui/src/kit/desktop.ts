import { startGlass } from "~/kit/glass"
import { quietNativeMenu } from "~/kit/native-menu"
import { onWindows } from "~/shell/on-windows"

export function bootDesktop(): void {
  quietNativeMenu()
  startGlass()
  if (onWindows()) void import("~/shell/windows-keys").then((m) => m.startWindowsKeys())
}

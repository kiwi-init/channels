import { startGlass } from "~/kit/glass"
import { quietNativeMenu } from "~/kit/native-menu"
import { startWindowsKeys } from "~/shell/windows-keys"

export function bootDesktop(): void {
  quietNativeMenu()
  startGlass()
  startWindowsKeys()
}

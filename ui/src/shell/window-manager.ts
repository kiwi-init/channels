type Page = Pick<HTMLElement, "dataset">

export function markWindowManager(search: string, page: Page): void {
  const wm = new URLSearchParams(search).get("wm")
  if (wm === "floating" || wm === "tiling") page.dataset["wm"] = wm
}

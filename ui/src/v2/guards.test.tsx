import "~/i18n/en/v2"
import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { CrashedBar, CrashedSheet, CrashedSide } from "~/v2/guards"
import { SIDE_ID } from "~/v2/side-toggle"

const nothing = () => {}
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*?(?:aria-label="([^"]*)"[^>]*)?>([^<]*)/g)].map((m) => m[1] ?? m[2] ?? "")

test("a crashed sheet is still a dialog with a way out", () => {
  const html = renderToStaticMarkup(
    <CrashedSheet close={nothing}>
      <p>it broke</p>
    </CrashedSheet>
  )
  expect(html).toContain('role="dialog"')
  expect(buttons(html)).toEqual(["Close"])
  expect(html).toContain("it broke")
})

test("a crashed palette keeps its place above the sheets", () => {
  const html = renderToStaticMarkup(
    <CrashedSheet palette close={nothing}>
      <p>it broke</p>
    </CrashedSheet>
  )
  expect(html).toContain("v2-scrim is-palette")
})

test("a crashed top bar keeps the window's controls, the way to the sidebar and a retry", () => {
  const bar = (sideOpen: boolean, again = false) => renderToStaticMarkup(<CrashedBar sideOpen={sideOpen} openSide={nothing} retry={nothing} again={again} end={<i>window controls</i>} />)
  expect(buttons(bar(false))).toEqual(["Show sidebar", "Try again"])
  expect(buttons(bar(true))).toEqual(["Try again"])
  expect(buttons(bar(true, true))).toEqual(["Try again", "Reload"])
  expect(bar(true)).toContain("window controls")
})

test("a crashed sidebar can still be closed", () => {
  const html = renderToStaticMarkup(
    <CrashedSide over={false} close={nothing}>
      <p>it broke</p>
    </CrashedSide>
  )
  expect(buttons(html)).toEqual(["Hide sidebar"])
  expect(html).toContain(`id="${SIDE_ID}"`)
})

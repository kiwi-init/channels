import {
  Activity01Icon,
  Add01Icon,
  AiSearch02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp02Icon,
  AtIcon,
  BotIcon,
  BubbleChatIcon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  CircleDashedIcon,
  ComputerIcon,
  ComputerPhoneSyncIcon,
  Copy01Icon,
  Delete02Icon,
  DocumentValidationIcon,
  Download01Icon,
  Folder01Icon,
  Gif01Icon,
  GitBranchIcon,
  GitMergeIcon,
  GithubIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  Home01Icon,
  Image01Icon,
  InboxIcon,
  InformationCircleIcon,
  Link01Icon,
  LinkSquare02Icon,
  Loading03Icon,
  MinusSignCircleIcon,
  MinusSignIcon,
  MoreHorizontalIcon,
  NotificationOff01Icon,
  PaintBoardIcon,
  PencilEdit02Icon,
  Search01Icon,
  Settings02Icon,
  SidebarLeftIcon,
  SmartPhone01Icon,
  SquareIcon,
  Tick02Icon,
  UnavailableIcon,
  UserCircleIcon,
  UserMultipleIcon,
  UserQuestion01Icon,
} from "@hugeicons/core-free-icons"
import ArrowSquareOutGlyph from "@phosphor-icons/core/light/arrow-square-out-light.svg"
import AtGlyph from "@phosphor-icons/core/light/at-light.svg"
import BellSlashGlyph from "@phosphor-icons/core/light/bell-slash-light.svg"
import CheckCircleGlyph from "@phosphor-icons/core/light/check-circle-light.svg"
import CircleDashedGlyph from "@phosphor-icons/core/light/circle-dashed-light.svg"
import DesktopGlyph from "@phosphor-icons/core/light/desktop-light.svg"
import DeviceMobileGlyph from "@phosphor-icons/core/light/device-mobile-light.svg"
import DevicesGlyph from "@phosphor-icons/core/light/devices-light.svg"
import DownloadSimpleGlyph from "@phosphor-icons/core/light/download-simple-light.svg"
import GifGlyph from "@phosphor-icons/core/light/gif-light.svg"
import GitBranchGlyph from "@phosphor-icons/core/light/git-branch-light.svg"
import GitMergeGlyph from "@phosphor-icons/core/light/git-merge-light.svg"
import GitPullRequestGlyph from "@phosphor-icons/core/light/git-pull-request-light.svg"
import GithubLogoGlyph from "@phosphor-icons/core/light/github-logo-light.svg"
import LinkGlyph from "@phosphor-icons/core/light/link-light.svg"
import MinusCircleGlyph from "@phosphor-icons/core/light/minus-circle-light.svg"
import PaletteGlyph from "@phosphor-icons/core/light/palette-light.svg"
import PencilSimpleGlyph from "@phosphor-icons/core/light/pencil-simple-light.svg"
import ProhibitGlyph from "@phosphor-icons/core/light/prohibit-light.svg"
import SparkleGlyph from "@phosphor-icons/core/light/sparkle-light.svg"
import SpinnerGapGlyph from "@phosphor-icons/core/light/spinner-gap-light.svg"
import TrashGlyph from "@phosphor-icons/core/light/trash-light.svg"
import UserCircleGlyph from "@phosphor-icons/core/light/user-circle-light.svg"
import XCircleGlyph from "@phosphor-icons/core/light/x-circle-light.svg"
import { createElement } from "react"

import type { Glyph } from "~/kit/phosphor"

/** Hugeicons' glyph: the elements it draws on a 24 grid. */
export type V1Glyph = readonly (readonly [string, { readonly [key: string]: string | number }])[]

export const V1_ISSUE: V1Glyph = [
  ["circle", { cx: "12", cy: "12", r: "8.5", stroke: "currentColor", strokeWidth: "1.5" }],
  ["circle", { cx: "12", cy: "12", r: "2", fill: "currentColor" }],
]

/** v1's icons by name, as they were before v2 moved the app to Phosphor. A name v1 never had draws v2's. */
export const V1_GLYPHS: Partial<Record<string, V1Glyph>> = {
  send: ArrowUp02Icon,
  plus: Add01Icon,
  image: Image01Icon,
  minus: MinusSignIcon,
  more: MoreHorizontalIcon,
  expand: SquareIcon,
  restore: Copy01Icon,
  close: Cancel01Icon,
  search: Search01Icon,
  updates: Activity01Icon,
  reply: ArrowTurnBackwardIcon,
  thread: BubbleChatIcon,
  check: Tick02Icon,
  chevron: ArrowRight01Icon,
  down: ArrowDown01Icon,
  back: ArrowLeft01Icon,
  forward: ArrowRight01Icon,
  copy: Copy01Icon,
  folder: Folder01Icon,
  pr: GitPullRequestIcon,
  issue: V1_ISSUE,
  github: GithubIcon,
  people: UserMultipleIcon,
  home: Home01Icon,
  sidebar: SidebarLeftIcon,
  tray: InboxIcon,
  gear: Settings02Icon,
  spec: DocumentValidationIcon,
  agent: BotIcon,
  needs: UserQuestion01Icon,
  info: InformationCircleIcon,
}

/** The Hugeicons glyph each screen drew in v1 where v2 draws a Phosphor one. */
export const V1_OF: ReadonlyMap<Glyph, V1Glyph> = new Map<Glyph, V1Glyph>([
  [ArrowSquareOutGlyph, LinkSquare02Icon],
  [AtGlyph, AtIcon],
  [BellSlashGlyph, NotificationOff01Icon],
  [CheckCircleGlyph, CheckmarkCircle02Icon],
  [CircleDashedGlyph, CircleDashedIcon],
  [DesktopGlyph, ComputerIcon],
  [DeviceMobileGlyph, SmartPhone01Icon],
  [DevicesGlyph, ComputerPhoneSyncIcon],
  [DownloadSimpleGlyph, Download01Icon],
  [GifGlyph, Gif01Icon],
  [GitBranchGlyph, GitBranchIcon],
  [GitMergeGlyph, GitMergeIcon],
  [GitPullRequestGlyph, GitPullRequestIcon],
  [GithubLogoGlyph, GithubIcon],
  [LinkGlyph, Link01Icon],
  [MinusCircleGlyph, MinusSignCircleIcon],
  [PaletteGlyph, PaintBoardIcon],
  [PencilSimpleGlyph, PencilEdit02Icon],
  [ProhibitGlyph, UnavailableIcon],
  [SparkleGlyph, AiSearch02Icon],
  [SpinnerGapGlyph, Loading03Icon],
  [TrashGlyph, Delete02Icon],
  [UserCircleGlyph, UserCircleIcon],
  [XCircleGlyph, CancelCircleIcon],
])

/** A pull request's mark in v1, by its state: v2 draws draft and closed with the open one. */
export const V1_PR: Record<"open" | "draft" | "merged" | "closed", V1Glyph> = {
  open: GitPullRequestIcon,
  draft: GitPullRequestDraftIcon,
  merged: GitMergeIcon,
  closed: GitPullRequestClosedIcon,
}

const STROKE = 1.8
const ROUND = { stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", strokeWidth: "1.5" } as const

/** v1's icon element, drawn as it was before v2. */
export function V1GlyphIcon({ glyph, size = 16, label }: { glyph: V1Glyph; size?: number; label?: string | undefined }) {
  return (
    <svg
      className="icon"
      width={`${size / 16}rem`}
      height={`${size / 16}rem`}
      viewBox="0 0 24 24"
      fill="none"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {glyph.map(([tag, glyphAttrs], i) => {
        const attrs = "stroke" in glyphAttrs || "fill" in glyphAttrs ? glyphAttrs : { ...glyphAttrs, ...ROUND }
        return createElement(tag, { ...attrs, ...("strokeWidth" in attrs ? { strokeWidth: STROKE } : {}), key: i })
      })}
    </svg>
  )
}

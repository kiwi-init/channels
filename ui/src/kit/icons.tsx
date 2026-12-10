import ArrowBendUpLeftGlyph from "@phosphor-icons/core/light/arrow-bend-up-left-light.svg"
import ArrowUpGlyph from "@phosphor-icons/core/light/arrow-up-light.svg"
import CaretDownGlyph from "@phosphor-icons/core/light/caret-down-light.svg"
import CaretLeftGlyph from "@phosphor-icons/core/light/caret-left-light.svg"
import CaretRightGlyph from "@phosphor-icons/core/light/caret-right-light.svg"
import PencilSimpleGlyph from "@phosphor-icons/core/light/pencil-simple-light.svg"
import CaretUpGlyph from "@phosphor-icons/core/light/caret-up-light.svg"
import ChatCircleGlyph from "@phosphor-icons/core/light/chat-circle-light.svg"
import CheckGlyph from "@phosphor-icons/core/light/check-light.svg"
import CopyGlyph from "@phosphor-icons/core/light/copy-light.svg"
import DotsThreeGlyph from "@phosphor-icons/core/light/dots-three-light.svg"
import FileTextGlyph from "@phosphor-icons/core/light/file-text-light.svg"
import FlowArrowGlyph from "@phosphor-icons/core/light/flow-arrow-light.svg"
import FolderSimpleGlyph from "@phosphor-icons/core/light/folder-simple-light.svg"
import GearSixGlyph from "@phosphor-icons/core/light/gear-six-light.svg"
import GitPullRequestGlyph from "@phosphor-icons/core/light/git-pull-request-light.svg"
import GithubLogoGlyph from "@phosphor-icons/core/light/github-logo-light.svg"
import HouseGlyph from "@phosphor-icons/core/light/house-light.svg"
import ImageGlyph from "@phosphor-icons/core/light/image-light.svg"
import InfoGlyph from "@phosphor-icons/core/light/info-light.svg"
import MagnifyingGlassGlyph from "@phosphor-icons/core/light/magnifying-glass-light.svg"
import MinusGlyph from "@phosphor-icons/core/light/minus-light.svg"
import PauseGlyph from "@phosphor-icons/core/light/pause-light.svg"
import PlayGlyph from "@phosphor-icons/core/light/play-light.svg"
import PlusGlyph from "@phosphor-icons/core/light/plus-light.svg"
import PulseGlyph from "@phosphor-icons/core/light/pulse-light.svg"
import SealQuestionGlyph from "@phosphor-icons/core/light/seal-question-light.svg"
import SidebarSimpleGlyph from "@phosphor-icons/core/light/sidebar-simple-light.svg"
import SignInGlyph from "@phosphor-icons/core/light/sign-in-light.svg"
import SquareGlyph from "@phosphor-icons/core/light/square-light.svg"
import TerminalWindowGlyph from "@phosphor-icons/core/light/terminal-window-light.svg"
import TrayGlyph from "@phosphor-icons/core/light/tray-light.svg"
import UsersGlyph from "@phosphor-icons/core/light/users-light.svg"
import XGlyph from "@phosphor-icons/core/light/x-light.svg"
import type { Glyph } from "~/kit/phosphor"

export type { Glyph }

export const ISSUE: Glyph = {
  d: "M128,26A102,102,0,1,0,230,128,102.12,102.12,0,0,0,128,26Zm0,192a90,90,0,1,1,90-90A90.1,90.1,0,0,1,128,218ZM148,128a20,20,0,1,1-20-20A20,20,0,0,1,148,128Z",
}

const GLYPHS = {
  send: ArrowUpGlyph,
  plus: PlusGlyph,
  image: ImageGlyph,
  minus: MinusGlyph,
  more: DotsThreeGlyph,
  expand: SquareGlyph,
  restore: CopyGlyph,
  close: XGlyph,
  search: MagnifyingGlassGlyph,
  updates: PulseGlyph,
  reply: ArrowBendUpLeftGlyph,
  thread: ChatCircleGlyph,
  check: CheckGlyph,
  chevron: CaretRightGlyph,
  down: CaretDownGlyph,
  up: CaretUpGlyph,
  back: CaretLeftGlyph,
  forward: CaretRightGlyph,
  join: SignInGlyph,
  copy: CopyGlyph,
  folder: FolderSimpleGlyph,
  pr: GitPullRequestGlyph,
  issue: ISSUE,
  github: GithubLogoGlyph,
  people: UsersGlyph,
  home: HouseGlyph,
  sidebar: SidebarSimpleGlyph,
  panel: { d: SidebarSimpleGlyph.d, mirrored: true },
  route: FlowArrowGlyph,
  tray: TrayGlyph,
  gear: GearSixGlyph,
  spec: FileTextGlyph,
  agent: TerminalWindowGlyph,
  needs: SealQuestionGlyph,
  info: InfoGlyph,
  play: PlayGlyph,
  pause: PauseGlyph,
  edit: PencilSimpleGlyph,
} satisfies Record<string, Glyph & { readonly mirrored?: boolean }>

export type IconName = keyof typeof GLYPHS

export function Icon({ name, size = 16, label }: { name: IconName; size?: number; label?: string }) {
  return <GlyphIcon glyph={GLYPHS[name]} size={size} label={label} />
}

/** An icon from its glyph, for a screen that loads later and brings its own (the GitHub mark on sign-in). */
export function GlyphIcon({ glyph, size = 16, label }: { glyph: Glyph & { readonly mirrored?: boolean }; size?: number; label?: string | undefined }) {
  return (
    <svg
      className="icon"
      width={`${size / 16}rem`}
      height={`${size / 16}rem`}
      viewBox="0 0 256 256"
      fill="currentColor"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d={glyph.d} transform={glyph.mirrored ? "matrix(-1 0 0 1 256 0)" : undefined} />
    </svg>
  )
}

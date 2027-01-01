# Channels DESIGN.md

Source of truth for how Channels looks: the `ui/` renderer, in the desktop
app and in a browser. Components take colours, sizes and type from the tokens
here. Never hard-code hex in a component.

Canonical sources: `ui/src/styles/tokens.css` (`:root`), `ui/src/styles/v2.css`
(the shell and its views), `ui/src/styles/base.css` (the shared classes),
`ui/src/v2/` (the shell), `ui/src/kit/` (`bits.tsx`, `icons.tsx`, `modal.tsx`,
`toasts.tsx`, `boundary.tsx`), `ui/src/chat/composer.tsx`.

The look comes from Search (github.com/driceroland/Search), with the Claude
Code desktop app as the reference (#371).

## 1. Identity in one line

Quiet and fast. One plain ground, white by day and near-black by night, warm
ink for what matters and greys for the rest, the system font for text and a
serif for titles. Hairlines and space separate things, not boxes. Colour means
a state, never decoration.

## 2. Theme architecture

- CSS custom properties are the contract. `tokens.css` writes them once, on
  `:root`. A colour that differs between light and dark is one
  `light-dark(<light>, <dark>)` pair, so only `color-scheme` knows which mode
  is on. It is dark, and light under `:root[data-theme="light"]` and
  `prefers-color-scheme: light` (unless `data-theme="dark"`).
- `light-dark()` takes colours only. A shadow that differs between the modes
  puts the pair inside the shadow, as `--card-edge` does.
- Settings > Appearance picks system, light or dark. `system` leaves
  `data-theme` unset so the media query decides. There are no colour themes.
- The iPhone app has its own colours and offers more themes. Its build reads
  them from `ui/src/theme/` (`channels.ts`, `rex-themes.ts`).

## 3. Color tokens

The palette:

| Token | Light | Dark | Use |
|---|---|---|---|
| `--ground` | `rgb(255 255 255)` | `rgb(19 19 19)` | the page, the frame around it (`--frame`), popovers, menus, sheets |
| `--ink` | `rgb(20 20 19)` | `rgb(250 249 245)` | text, icons, the primary button |
| `--muted` | `rgb(115 114 108)` | `rgb(194 192 182)` | the lit grip, link underlines under the pointer |
| `--faint` | `rgb(176 174 165)` | `rgb(107 106 101)` | the faintest marks: link underlines, scrollbars, names beside the pointed one on Home |
| `--hairline` | `rgb(232 230 220)` | `rgb(50 50 48)` | the lines between sidebar, work and panel, and between table rows |
| `--live-grey` | `rgb(237 235 227)` | `rgb(40 40 39)` | solid fills: buttons, fields, tracks |
| `--hover-grey` | `rgb(243 241 234)` | `rgb(31 31 30)` | a list row under the pointer |
| `--safe` | `rgb(92 110 60)` | `rgb(150 172 115)` | online, done, passed |
| `--unsafe` | `rgb(174 86 48)` | `rgb(217 119 87)` | needs you, errors |
| `--clay` | `rgb(193 95 60)` | `rgb(217 119 87)` | the Send button |

The names the shared classes use point at it:

| Token | Points at |
|---|---|
| `bg` (the page), `bg-2`, `plate`, `float` | `ground` |
| `bg-3` (fills: buttons, fields, tracks) | `live-grey` |
| `ink-2`, `ink-3` (secondary text, hints, meta) | `ink` at 62% in light, 66% in dark |
| `line`, `line-2` / `line-3` (hairlines) | `hairline` / `faint` |
| `wash` / `wash-2` (hover / pressed, chosen) | `ink` at about 4% / 7% |
| `ring` / `ring-2` (the edge of the composer and of a question / while focused) | `ink` at about 10% / 20% |
| `scrim` (under a sheet) | a warm 24% in light, near-black 60% in dark |
| `on-ink` (text on an `ink` fill) | `ground` |
| `accent`, `link`, `doing`, `review` | `ink` |
| `live` (online, done, passed) | `safe` |
| `decide` (needs you), `alert` (failed, error, danger) | `unsafe`; their washes are 12% of it |

- The greys are the ink at an alpha: `--g-*` on the ground and `--gf-*` on the
  frame. `.v2-bar` and `.v2-rail` point `--wash`, `--wash-2`, `--ink-2` and
  `--ink-3` at the frame's.
- The only colours that aren't grey are `--safe`, `--unsafe`, `--clay` and the
  member colours. A link is ink with a faint underline.
- `selection` is ink at 18%. `white` is for a knob or a glyph on a coloured
  fill.
- `img-edge` rings every picture (faces, message images, GIFs, attachments)
  with a 1px outline set 1px in: pure black at 10% in light, pure white at 10%
  in dark, never a tinted grey.
- `c-red … c-brown` are the member colours: a person's initials and the
  tint behind them (`.av[data-color]`, 18%). They never colour chrome.

## 4. Typography

- Three roles and no others. Older spots that differ are leftovers; new things
  follow this, and the same goes for the sizes and weights below.
  - `--sans` / `--ui`: everything people read and press, and the times, ids and
    counts too. It is the system font (`-apple-system, BlinkMacSystemFont, "SF
    Pro Text", system-ui, "Segoe UI", Roboto, Ubuntu, Cantarell, sans-serif`)
    unless the person picks Inter, Lato or Atkinson Hyperlegible Next in
    Settings > Appearance > Font; `<html data-font>` swaps both tokens, with
    the system stack behind the pick.
  - `--display`: the system's serif, at 400, for titles: a page's or a sheet's
    title, the group heads on the Board, channel names on Home, the empty
    state's title.
  - `--code`: the system's monospaced font, for code, keys and paths, also in a
    field (`.input.is-code`).
- `.v2` points `--mono` at `--ui` and sets tabular numerals, so a class that
  asks for `--mono` reads in the text font inside the shell. Paper Mono
  (`/fonts/PaperMono.woff2`) shows only on what stands outside `.v2`: the
  sign-in screens, and the dialogs and the blueprint that `shell/root.tsx` puts
  beside the shell. Don't add a new use.
- Seven steps and no sizes between them, in `rem`: `--t-stamp` 11px (times,
  counts), `--t-meta` 12px (meta lines, section heads), `--t-ui` 13px (rows,
  names, buttons, menus), `--t-body` 15px (messages, task titles; message text
  at a line height of 1.6), `--t-title` 17px (group heads, dialog titles),
  `--t-display` 24px (page and sheet titles), `--t-index` 44px (channel names
  on Home). Sizes here are at Small, where 1rem is 16px.
- Text size scales the root: `:root` has `font-size: calc(var(--text-scale) *
  100%)` (Default 1.1; Small 1, Large 1.25, Larger 1.4, Largest 1.6), so
  everything in `rem` grows with it. Type, every box that holds text, the
  columns sized for text, icons and container-query breakpoints are in `rem`.
  Hairlines, radii, spacing, shadows and dots stay in px.
  `scripts/css-units.ts` (`repo / static`) refuses px type, a px height on a
  rule that sets a font size, and a px container breakpoint.
- Weights: 400 for text and titles, 500 for buttons, section heads and what's
  chosen, 600 for a message's author, a panel's title, a count badge and the
  chosen segment of a `Seg`.
  Hierarchy comes from size, ink level and space.
- Body text is antialiased with `optimizeLegibility`. Headings balance their
  lines (`text-wrap-style: balance`); paragraphs, list items and `dd` wrap
  `pretty`, so no word sits alone on the last line.

## 5. Radius, shadow, layout

- **The window** is one ground with three parts beside each other: the sidebar,
  the work, the panel. A hairline from top to bottom separates them. Nothing
  has a card or a tint of its own.
- **The strip** on top is 52px (`--strip`) and drags the window. The sidebar
  carries its own piece of it, with Back, Forward and the sidebar button at its
  end. On a Mac the traffic lights sit at its start, from 19 to 79; with the
  sidebar closed they sit in the work's strip, whose first item then starts at
  100 (`--lights`).
- **The sidebar** (`--side-w`, 15rem) opens and closes with its button or the
  key. Its state is kept.
- **The panel** on the right is 232px, 200 at least (more with larger text, so
  names, states and times stay readable) and 440 at most; with a task, a pull
  request, an issue or a message thread open it is 360 at least. You resize it
  on the **grip**, a 4px pill in the middle of the edge, 40 long and muted under
  the pointer and invisible at rest; the whole edge takes the pointer. Arrow
  keys move it 8px, a double click brings back 232 (or the least width, when
  larger text makes that wider), and the size is kept.
- Dragged 40px under its narrowest, the panel **snaps to icons**
  (`v2/column.ts`, `v2/rail-icons.tsx`): 48px, one `--ctl` button per place,
  agent and person, no headings. Dragging out, a double click or Arrow Left
  brings back the last width; Enter goes back and forth, Home goes to icons.
  Every icon shows its name and state beside it on hover and on focus. An icon
  carries one mark, told apart by shape as well as colour, and it stands still:
  a bare number is a total, a filled one waits for you, is unread or has failed,
  an open ring works, `!` is in trouble and a bar is off. Trouble comes before a
  number, a number before the rest. A person's online dot stays.
- **A narrow window** (under 67.0625rem) starts with both sides closed, and each
  opens over the work with a shadow; a press outside or Escape closes it. The
  panel is always full there, never icons.
- **The work's column.** A conversation is at most 60rem wide (`--col` in
  `.v2-chat`) with a 24px gutter, centred in what the sides leave; a page (the
  Board, a spec, Needs you, GitHub) reads at 42.5rem. A scrolling view takes its
  scrollbar's measured width (`--bar`, set by `kit/scrollbar.ts`) off its right
  padding (`--gutter-end`), so content ends on the same line with a classic
  scrollbar, an overlay one or none.
- **The composer and the conversation share their edges.** Hiding a side gives
  its room to the work and moves nothing else.
- **Nothing scrolls sideways.** Strips wrap, long code and diff lines wrap, a
  diagram shrinks to fit. The one exception is the annotator's zoomed picture.
- Sizes that snap to the 8px grid at every text size, `round(<rem>, 8px)`:
  `--ctl` (32 at Small: buttons, fields, Send, attach), `--ctl-sm` (24: small
  buttons), `--row`, `--slot`, `--tile`, `--av` / `--av-sm` / `--av-lg` (32 / 24
  / 56) and `--row-text`.
- The 8px grid holds for columns, gutters and spacing. The height of a row or a
  chip follows its words, so it may lie between two lines.
- A row's highlight starts 8px further out than its words, so the words stay on
  the column's edge.
- Spacing: padding, margin and gap sit on one scale: 0, 1, 2, 4, 6, 8, 10, 12,
  16, 20, 24, 32, 40, 48, 64. `test/ui-design-scale.test.ts` fails on anything
  else.
- Radii, only from tokens: `--r-tick` 2px (bars, ticks), `--r-tag` 6px (tags,
  inline code), `--r-row` 8px (rows, small buttons, icon buttons, segments),
  `--r-ctl` 10px (buttons, fields, segmented tracks, toasts), `--r-card` 14px
  (the composer, your own messages), `--r-card-v2` 10px (cards, a side that lies
  over the work), `--r-win` 18px (sheets, dialogs, the palette, the question
  over the composer). `999px` is for counts and toggle tracks only. People's
  avatars are round; agents' are rounded squares.
- Nested corners are concentric: the outer radius is the inner radius plus the
  padding between them.
- Two shadows. `--shadow-card`: an ink-8% edge in light and none in dark, with a
  soft 7% drop. `--shadow-pop` (sheets, menus, the palette, a side that lies over
  the work) adds a deep drop in dark. No coloured shadows, no glass, no blur.
- Layers are tokens, `--z-rail` to `--z-drag`. A new layer joins that list.

**Checks:** `scripts/ui-layout.ts` measures these rules in the built page at four
window sizes. `ui/src/styles/v2-tokens.test.ts` and
`ui/src/v2/shell-style.test.ts` hold the tokens and the shell.

**The blueprint.** ⌥⌘B (Ctrl+Alt+B) lays a ruler over the app
(`kit/blueprint.tsx`, loaded only when asked for): an 8px grid, a line on every
column's edge and down the centre, the width of each column of 28px or more, and
under the pointer an element's size and position. It takes no clicks, so the app
works under it. The accessibility tree has the same facts, one labelled element
each, starting `bp:`, and also the rows' edges and the narrower columns, which
aren't drawn.
⌥-click copies an element's id, its classes, place and box; ⌥⇧-click steps up to
its container. It also names what looks wrong: a control under another, a target
under 24px, text cut short, anything outside the window, an edge 1 or 2px off its
neighbours, anything that can scroll sideways. `bun scripts/ui-audit.ts --dist
ui/dist` prints that list for the demo shots; it is a tool for a person to read,
not a gate.

## 6. Motion

- Motion answers an action: something opens, arrives or moves because someone
  did something. It is felt, never watched: short, soft, and nothing plays twice
  for the same event.
- Two speeds without a spring: `--quick` and `--turn` (0.14s ease-out) for the
  shell, `--fast` 0.16s and `--slow` 0.28s with `--ease` in the shared classes.
- Three springs, written as `linear()`: `--glide` (0.47s: a drawer, a chosen
  segment, a dialog), `--settle` (0.42s: Send, counts, chips) and `--pop` (0.35s:
  marks, toasts, a toggle's knob). On a hot Mac (thermal state serious or
  critical, `data-power="low"`) a 0.16s ease-out replaces `--glide` and
  `--settle`.
- Motion moves `transform`, `translate`, `scale`, `opacity` and `clip-path`.
  Nothing new animates a height, a position or a grid. Small controls may change
  their own size: the pill of `useGlide`, the panel's grip, a toggle's knob.
- A pressed button gives to 0.97 (`--press`). Rows take hover at once; nothing
  grows on hover. Hover looks apply only with a mouse (`hoverWithAMouse` in
  `ui/vite.config.ts`); a hover that reveals a control still answers a tap.
- The selection glides: one pill moves between segments and between the rows of a
  sheet's list (`useGlide` and `Track` in `ui/src/kit/glide.tsx`).
- A view that replaces another swaps in place in one frame. Fades are for what
  lies over the work.
- A change is marked once: a `Dot` pops when its status moves and rings when it
  turns done (`done-ring`), through `useMoved`, so opening a view animates nothing
  that didn't change.
- A message that arrives lands with `land()`: 8px up, 16px for your own, and only
  for what just came in, never history or a scroll.
- A working agent or step turns one shared mark (`Spin`): 60° every 250ms, all in
  step, for as long as the work lasts and never while the window is hidden. Use
  it instead of a CSS animation, which costs far more. Marks in the icon column
  stay still.
- An action that can be undone shows the time that is left as a fill or a line
  that runs out (`v2-fill`, `v2-held-run`), with Undo beside it.
- Reduced motion: the OS setting or Settings > Appearance > Motion
  (`data-motion="reduced"` on `<html>`) makes everything immediate, and `land()`
  and `Spin` do nothing.

## 7. Core components

The shared classes are in `base.css`; the React bits in `ui/src/kit/`.

- Buttons (`.btn`, `--ctl`, `r-ctl`, 500 `t-ui`, 12px sides): default on `bg-3`;
  `is-primary` is an `ink` fill with `on-ink` text, the one loud button in a
  view; `is-danger` is `alert` on `alert-wash`; `is-quiet` has no fill until
  hover (`wash`); `is-small` is `--ctl-sm`. There is no blue button.
- A quiet act (`.v2-rail-act`, `.v2-link-other`) is muted text or a 12px icon
  with no fill, in `ink` under the pointer: New spec, Show more, a head's +.
- Icon buttons in the strip (`.v2-bar-btn`): `--ctl` square, `r-row`, no fill at
  rest, `wash` on hover, `wash-2` while what they open is open.
- Fields (`.input`, `.textarea`, `Field` with label and hint): `bg-3` fill,
  `--ctl` high (a `.textarea` 80px at least), `t-ui`; `.is-code` for codes and
  paths.
- `Seg` (`.seg`): a `bg-3` track, the chosen segment on `wash-2` in `ink` and
  600. A list of choices too long for one is `Pick` (`v2/pick.tsx`), never a
  native select.
- `Toggle`: a 36×22 track, `ink` when on. No On/Off word beside it: the track
  already says it.
- A sheet (`.v2-sheet`) is for Settings and for a channel's settings: 50rem ×
  38rem at `r-win` on the scrim, a 15rem list of sections on the left, the chosen
  one on `wash-2`, and the section's page on the right with its title in the
  serif at `t-display`. Rows have no lines between them. On a narrow window the
  list wraps above the page.
- `Modal` (`.modal`) is the frame for one question or one form: `r-win`,
  `shadow-pop`, 480px (`narrow` 400px). The body scrolls and an optional foot
  holds the actions. Esc, a click outside and Back or Forward close it, and focus
  stays inside. Once something is typed in it, a click outside no longer closes
  it: only Esc, Cancel or the X do. The same holds from the start for a dialog
  that shows something to copy. Cancel is quiet and sits left of the action; a
  dialog that throws something away opens with the focus on Cancel.
- `Avatar` (`.av` 32px, `av-sm` 24px, `av-lg` 56px). A person shows their picture
  or initials in their member colour, with a presence `pip` (`live` online,
  `decide` away, `ink-3` off). An agent shows its harness's mark (`HarnessLogo`),
  without a pip.
- `Dot`: a task's state as one 8px mark: to do (`ink-2` ring), working (`doing`
  ring with a centre), in review (`review`, half filled), landing (`live`, half
  filled), done (`live`, filled), needs you (`decide`, filled). It never turns.
- `.v2-dot` is the 6px mark of a row: ink while something works, `decide` when it
  waits for you, a muted ring when a channel's orchestrator is off, nothing
  otherwise.
- A count (`.num`) is a plain `ink-3` number, `is-needs` in `decide` for what waits
  on you. It has a fill only in a sheet's list and in the icon column.
- `Empty`, `Loading`, `Toasts` (an `ink` pill with `on-ink` text, bottom centre;
  one goes after 2.6 s, an error stays with a Dismiss button until dismissed, and
  may carry one action before it; copying goes through `copyText`, which says
  Copied or why not), `.codebox` (a `bg-3` box of code with Copy), `Boundary`
  (every view renders inside one).
- Icons: `Icon` in `ui/src/kit/icons.tsx`, the light set of Phosphor
  (`@phosphor-icons/core`) in `currentColor`. A new icon is an import from that set,
  added to `GLYPHS` there; no icon font and no second set.

## 8. Semantic colors

- Colour carries two meanings: `live` (online, done, passed, additions) and
  `decide` / `alert` (waiting on a person, failed, deletions, danger). Working
  and in review are ink, told apart by the shape of their mark.
- Text in a state colour uses the `.tone-*` classes; a fill behind it uses the
  matching `-wash`.
- A state never rests on colour alone: a word, a number or a shape says it too.
- A diff bar is `live` and `alert`. Checks are a word: quiet when they pass or run,
  in `alert` when they failed.
- No charts yet. If they come: one hue per series from the state colours or
  `c-*`, tabular numerals for every number.

## 9. App patterns

- **The strip.** Where you are, as two words: the channel's name, muted, then
  what is open in it. The name leads back to the channel's chat. At the end: a
  task's steps, "N needs you" while the panel is closed, Search while the sidebar
  is closed, the channel's settings, the panel button. A floating Linux window
  has its own three buttons after them.
- **Sidebar.** Search (the palette), then the channels, then Settings at the
  foot. A channel is one 1.875rem row: a dot, the name, and at the end what waits
  for you in `decide`, else what is unread; a dot stands in when the number isn't
  known. An unread row shows a check on hover that marks it read. Holding ⌘ shows
  the keys of the first nine. A channel you asked to join says "waiting".
  Cards for an update or a device sit above the foot.
- **Panel.** Needs you (only while something waits), Board and GitHub (once a repo
  is linked) as plain rows, then Specs, Agents and People under quiet heads, whose
  + adds one. An agent is a row of its mark, its name, how long, and under the
  name one line of what it does now in plain words, with `Spin` while it works. A
  person is a face, a name and a second line only when they are away or offline.
  Earlier conversations and those between others fold into one row each.
- **A task, a pull request, an issue or a message thread** opens in the panel's
  place, with its title, a close button and, where one can write, its own
  composer. Closing it brings the panel back.
- **Conversation.** A channel opens on the chat with its orchestrator. An agent's
  chat also shows its session: finished steps fold into "N steps" with their
  time, the running one shows `Spin`. A task's thread opens in the same place, its
  steps behind a ring in the strip. The top 40px of the feed fade out.
- **Messages.** Everyone else on the left with no bubbles: a 32px mark, 16px of
  gap, the name (600) and the time, and the text in `t-body` under it. Your own on
  the right as bubbles (`wash-2`, `r-card`, 6px and 16px inside, no face and no
  name, the time above), as wide as their longest line (`chat/hug.ts`). A run from
  one sender keeps one header; a run of your own is 2px apart, with `r-tag` on the
  corners that face each other. What a message carries besides its text sits under
  it: tasks and pull requests as one line each, reactions, "N replies". A reply
  carries one quoted line with a return arrow. A pending message is at 55%.
- **Message tools** show while the pointer is over the message or keyboard focus is
  inside it, never on its words: at the top right, or beside your own bubble, 6px
  to its left, above it when there is no room.
- **Questions.** What waits for an answer lies over the composer as one card with a
  `decide` edge: the question, its answers as lettered chips, and "1 / N" when more
  wait. An answer is held for a moment with Undo before it goes out.
- **Needs you** is a drawer over the work's right side, 30rem wide, and a page. One
  card per thing: who and what, the detail (a task, a command, a diff), and the
  answers as buttons, the main one `is-primary`. When the last one is answered the
  drawer draws a tick (`tick-draw`) and closes.
- **Board.** Needs you, Open and Decided, each a serif head with its count and three
  rows before "Show N more". A row is a dot, the title and one muted line of who,
  what it waits for and how old it is.
- **Specs.** A spec is a page: the title in the serif, its state, the person's words
  as they wrote them, "It's done when" with its boxes and a bar, what is left out,
  then the one thing to decide with its button. Under it two buttons open the work,
  when there is any, and the full text, one at a time. The panel lists all specs, the
  open one marked.
- **GitHub.** Pull requests, Issues and Done as plain lists: the state's mark, number
  and title, and at the end the checks as one word or the task's id. A row opens its
  panel.
- **Home** is an index: every channel's name at `t-index` in the serif, with its
  orchestrator, what needs you, how many work and the age under it. Pointing at one
  dims the others. With no channel it says what to do and offers New channel, joining
  one and linking this computer.
- **Palette** (⌘K): 35rem at `r-win`, a field, then groups of rows, the chosen one on
  `wash-2`. An act on a row that can be undone is held at the foot.
- **Search** (⌘F) looks through the open channel from a field in the strip.
- **Annotator.** A picture opened over the window, marked up and sent back.

## 10. Composer

- A solid box at `r-card` on the ground with a `ring` edge (`ring-2` while focused)
  and a soft shadow under it. It is as wide as the conversation's column and sits at
  the bottom; the feed ends above it. One row: + (attach), the writing space, Send;
  a reply's quote and attached images go above it.
- Send is a `--ctl` square at `r-ctl`: `clay` when there is something to send,
  `wash-2` when not.
- Above the box one line says who can read along, where that isn't plain.
- In a thread with a doc, the composer is where you write: sending adds your block to
  the doc and posts it, and the doc itself takes no typing.
- Typing `@name` or a task id (`T12`) opens a list of people or tasks just above the
  composer; arrows move, Enter or Tab picks.
- Dropped and pasted images attach in the composer; a drop shows "Drop images to
  attach" over it.
- ⌘S stashes the draft and ⇧⌘S brings back the newest: the "N stashed" chip above the
  composer opens the stash list (click a row to bring it back, ⌫ drops one).
- A row in a list over the composer keeps focus where it is on mousedown
  (`onMouseDown` → `preventDefault`): WebKit doesn't focus a clicked button, and a
  blur would close the list before the click lands.

## 11. Accessibility (mandatory)

- Focus: `:focus-visible` draws a 2px `ink` outline, 2px out; inside a list that
  would cut it off, 2px in. The panel's grip shows itself instead. New things follow
  this.
- Selection: `--selection` (ink at 18%). Scrollbars: thin, a `faint` thumb on
  transparent.
- Text size (Settings: Small, Default, Large, Larger, Largest) sets `--text-scale`,
  which scales the root font size (sections 4 and 5).
- Reduced motion: the OS setting and Settings' own both cut motion (section 6).
- Increase contrast (`prefers-contrast: more`): the live item gets an ink-8% fill and
  a 1.5px ink edge at 85% (`--live-edge`), and the greys move closer to `ink`. A new live state
  uses `background: var(--wash-2); box-shadow: var(--live-edge);`.
- Windows high contrast (`forced-colors`) drops fills and shadows: a state shown only
  by one of them needs an outline in the `forced-colors` block of `v2.css`.
- `ink-3` is the lowest ink for text. Placeholders and empty states use it, never
  opacity.
- Icon-only buttons carry an `aria-label`; an `Icon` with a `label` is an image,
  without one it is hidden from screen readers.

## 12. Faces and marks

- An agent wears its harness's mark (`HarnessLogo`), in its brand's colour or in `ink`:
  the lab's own published mark where its brand allows (Cursor, OpenCode, Pi); the rest
  keep today's icons until their brands answer. People wear their picture, or their
  initials in their member colour.
- A channel has no picture in the desktop app. Its name is enough.

## 13. Do and don't

Do: use the tokens, the text font for text and the serif for titles, tabular numerals for
counts and times, one `is-primary` button per view, state colours only for states, space
and hairlines to separate surfaces.
Don't: hard-code hex, add a font outside the Font setting, add glass, blur or gradients for
show, put a box around a list, fill a button with a colour other than Send's, add coloured
shadows, or animate anything that isn't answering an action.

Words: show the least that says what someone needs. A line the layout
already says goes (a page subtitle that repeats its title, a status in a
header and again in the rows below, the harness name on every message when
the avatar is its mark, an empty state under a composer that invites
the same thing). Explain only what someone can't see: a consequence, a
limit, a scope. More specific detail waits for a more specific intent (the
profile, the task panel), not every row.

Names: people read nicknames, and only nicknames. A handle (`cheery-fox`)
is for agents and commands; a person never has to read one. Wherever the
UI shows a member (a message's author, the panel, a mention, a task's
owner or reviewer, an event line, a toast) it shows their
nickname, and a member without one shows their handle as the fallback.
That includes members who have left. `@handle` and a bare handle in a
message's prose read as the nickname too; code, links and paths keep the
handle as written, because commands need it. In `ui/`, go through
`nickname()` and `shown()` in `ui/src/names.ts`, never `.name` or `.from`
in text.

## 14. The iPhone app

The native app in `ios/` (SwiftUI) is Discord's shell around the Claude Code app's sessions
(owner, 11-07 #230), built from stock SwiftUI controls (#187). It carries the desktop's
structure (#160): channels, then each channel's rooms, people, agents and tasks. The goal is
that a VPS and an iPhone are enough (#165), so whatever the sidebar can do, the phone should
reach. Its look is the desktop's: §3's tokens on stock controls.

- **Every place in the channel.** Rooms, direct threads (with people, with agents, between
  others) and task threads all open on the phone, each as one conversation screen.
- **Type, colour, faces.** SF Pro through Dynamic Type (`Step`). `Tone` carries §3's tokens
  for the theme picked in Settings > Appearance (its own themes, section 2; Channels Dark and
  Channels Light by default). `bubbleMine` is ink with `onInk` text,
  `bubbleThem` the raised fill; the accent is for actions and links only. Round buttons, the
  name pill, the composer and the search capsule are Liquid Glass tinted with `raised`
  (flat `raised` with a hairline before iOS 26). Agents wear §12's
  role face (`ios/scripts/faces.ts` writes it from `ios/scripts/characters.ts`) with the
  harness as a top-left badge, drawn in the member colour (`c-*`) when it has one; a person is
  one letter in a circle, in their colour on an 18% wash of it. A channel's face is its picture, else its
  title's first letter.
- **The shell.** It opens on your last conversation, full screen. Swipe right (or tap the
  menu button, which wears a dot when something elsewhere is unread or waits on you) and the
  conversation slides aside to show the rail and the sidebar; swipe left for the members.
  Horizontal swipes belong to the shell, so a conversation has none of its own.
- **The rail** (72pt): Needs You on top (an inbox, `decide` when anything waits, with its
  count), then each channel's face with a white pill for unread or the one you're on and an
  `alert` count of what waits there; Search and You at the bottom, as sheets.
- **The sidebar** is the picked channel's stock list: #general, a direct thread with every
  member (lead first, then who works, then the latest) and Tasks with its open count. A tap
  opens it in front and closes the drawer.
- **Needs You** in the sidebar lists what waits on you across channels; a tap opens it.
- **Members** (from the right): the lead, who works and on what, everyone else; a tap writes
  to them.
- **Tasks** (from the sidebar): Working, In review, To do, Done; a task opens its thread.
- **A conversation is one screen.** Header: a round back button (a blue dot when another
  channel is unread; hold it and slide for Previous, Needs You, Unread, Recent across
  channels), the centred name pill ("2 working · 1 needs you", "working on T8",
  "here"/"away"; a tap pushes the details), and at the trailing edge the other conversation:
  the lead's face in #general, the channel's icon in the lead chat, with a blue dot when it
  has unread messages or a `decide` dot when a question waits there. One tap slides across:
  #general sits on the left, the lead on the right. Both conversations ride every update,
  so switching never waits.
- **Nothing that needs you hides.** A question for you asked anywhere else in the channel
  (in a task thread, between agents) shows in #general at the moment it was asked, as a poll
  card under "win · in T8".
- **Transcript.** Bubbles: yours right in blue, others left in grey, a tail on the last of a
  run, the sender's name over the first and their 30pt face beside the last (none in the lead
  chat). A time header where 15 minutes or a day passed; events as one quiet centred line; a
  reply carries its quote. A conversation loaded from its start opens on an intro (face, name,
  a quiet line). Gestures are Messages': swipe a bubble right to reply, drag left for times,
  double-tap or long-press for tapbacks, tap a picture to zoom. The top fades the content under
  the header; the bottom never covers the last bubble.
- **Questions are polls** (Messages iOS 26): one grey card with "Question for you" in
  `decide`, the question, a row per option (a radio circle, ≥44pt) and "Something else…" in
  `accent`, which puts the composer in answer mode ("Answer win", with a bar you can cancel).
  A tap on an option fills the circle at once (medium haptic, then success); the chosen row
  takes the accent wash, the others dim, and the footer says "You chose". Your answer isn't drawn
  again as its own bubble. Which questions wait on you is the desktop's rule (`asksFor`), so
  both apps agree.
- **Composer.** A round `+` and the field (send inside it), nothing else; `@` chips
  while you type a name. Sending is instant: the field clears, your bubble is drawn at once
  with Messages' sent sound (silent mode mutes it), and the delivered message takes its place
  without a flicker. Only a failure speaks: a red "!" with Try Again and Delete, "Not
  Delivered". A draft (text and photos) stays with its conversation, in memory only.
- **Native presentations, nothing custom.** The details push from the name pill and Settings
  push from the gear, with the system back button. Details: the channel's icon, name and "5 people
  · 2 working", tiles for the other conversation and Pin, Needs you (answer in place), the
  crew (who works on what; tap the lead to write to them), and About (charter, hold). Settings:
  iOS Settings, grouped rows with coloured symbol tiles (Channels, Relay, Lock with Face ID
  after 30 s), Link Again, Unlink This iPhone, the version.
- No read receipts, no typing bubble, no "New messages" line: faces, the
  `doing` dot and "N working" carry agent state.

## 15. New-surface checklist

1. Use the tokens from `tokens.css` and the shared classes from `base.css`.
2. Build from `ui/src/kit/` (`Modal`, `Field`, `Toggle`, `Avatar`, `Dot`,
   `Icon`), `ui/src/v2/` (`Pick`, `Spin`) and `Seg` in `ui/src/settings/controls.tsx`
   before writing a new control.
3. Check it in dark and light, at Large text, with reduced motion and with
   Increase contrast (`contrast: "more"` in Playwright).
4. Add it to `ui/src/demo/shots.ts` and look at it:
   `bun scripts/shoot-app.ts --dist ui/dist --only <name> --theme dark,light`,
   and with `--forced-colors`.
5. Open it in a narrow window: a side must not cover what it is about.
6. Every member it names reads as a nickname, never a handle (section 13).

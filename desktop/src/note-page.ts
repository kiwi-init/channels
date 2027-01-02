const STYLESHEET = /<link\b[^>]*\brel=["']?stylesheet\b[^>]*>/gi;

export const escapeText = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const againLink = (href: string, label: string): string => `<a class="again" href="${href}">${escapeText(label)}</a>`;

const NOTE_ACTIONS = ["minimize", "maximize", "close"] as const;
type NoteAction = (typeof NOTE_ACTIONS)[number];

const actionUrl = (action: NoteAction): string => `views://internal/kiwi-window-${action}`;

const NOTE_BUTTONS: Record<NoteAction, { label: string; glyph: string }> = {
  minimize: { label: "Minimize", glyph: "M0 5.5h10" },
  maximize: { label: "Maximize or restore", glyph: "M.5.5h9v9h-9z" },
  close: { label: "Close", glyph: "M0 0l10 10M10 0L0 10" },
};

export const windowActionOf = (url: string | null): NoteAction | null => NOTE_ACTIONS.find((action) => actionUrl(action) === url) ?? null;

const windowButtons = (): string =>
  `<nav class="wm">${NOTE_ACTIONS.map((a) => `<a class="wm-${a}" href="${actionUrl(a)}" draggable="false" aria-label="${NOTE_BUTTONS[a].label}" title="${NOTE_BUTTONS[a].label}"><svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true"><path d="${NOTE_BUTTONS[a].glyph}" /></svg></a>`).join("")}</nav>`;

export function notePage(index: string, role: "status" | "alert", body: string, platform: NodeJS.Platform = process.platform): string {
  const sheets = (index.match(STYLESHEET) ?? []).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="color-scheme" content="light dark" />
<title>Channels</title>
${sheets}
<style>
html, body { height: 100%; margin: 0; }
body { display: grid; place-items: safe center; background: var(--bg, Canvas); color: var(--ink, CanvasText); font: var(--t-ui, 13px) / 1.6 var(--ui, system-ui, sans-serif); -webkit-user-select: none; user-select: none; cursor: default; }
.drag { position: fixed; top: 0; right: 0; left: 0; height: 40px; -webkit-app-region: drag; }
.wm { position: fixed; top: 0; right: 0; display: flex; height: 40px; -webkit-app-region: no-drag; }
.wm a { display: grid; place-items: center; width: 46px; color: var(--ink-2, CanvasText); cursor: default; }
.wm a:hover { background: var(--wash-2, ButtonFace); color: var(--ink, CanvasText); }
.wm a.wm-close:hover { background: var(--alert, #c42b1c); color: var(--white, #ffffff); }
main { max-width: 400px; padding: 32px; }
h1 { margin: 0; font: 600 var(--t-body, 15px) / 1.4 var(--ui, system-ui, sans-serif); }
p { margin: 4px 0 0; color: var(--ink-2, CanvasText); }
p.next { margin-top: 12px; color: var(--ink, CanvasText); }
p.hint { margin-top: 12px; color: var(--ink-3, GrayText); font-size: var(--t-meta, 12px); }
dl { margin: 16px 0 0; display: grid; gap: 8px; }
dt { color: var(--ink-3, GrayText); font-size: var(--t-meta, 12px); }
dd { margin: 0; color: var(--ink-2, CanvasText); font: var(--t-meta, 12px) / 1.5 var(--mono, ui-monospace, monospace); overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; cursor: text; }
code { display: block; margin-top: 4px; color: var(--ink-2, CanvasText); font: var(--t-meta, 12px) / 1.5 var(--mono, ui-monospace, monospace); overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; cursor: text; }
details { margin-top: 16px; color: var(--ink-3, GrayText); font-size: var(--t-meta, 12px); }
ul { margin: 16px 0 0; padding: 0; list-style: none; display: grid; gap: 12px; }
li p { color: var(--ink-3, GrayText); font-size: var(--t-meta, 12px); }
.choice { display: inline-flex; align-items: center; height: var(--ctl, 32px); padding: 0 12px; border-radius: var(--r-ctl, 10px); background: var(--bg-3, ButtonFace); color: var(--ink, CanvasText); font: 500 var(--t-ui, 13px) var(--ui, system-ui, sans-serif); text-decoration: none; cursor: default; }
.choice:hover { box-shadow: inset 0 0 0 99px var(--wash, transparent); }
li:first-child .choice { background: var(--ink, CanvasText); color: var(--on-ink, Canvas); font-weight: 600; }
li:first-child .choice:hover { box-shadow: none; opacity: 0.88; }
.again { display: inline-flex; align-items: center; height: var(--ctl, 32px); margin-top: 20px; padding: 0 12px; border-radius: var(--r-ctl, 10px); background: var(--ink, CanvasText); color: var(--on-ink, Canvas); font: 600 var(--t-ui, 13px) var(--ui, system-ui, sans-serif); text-decoration: none; cursor: default; }
.again:hover { opacity: 0.88; }
</style>
</head>
<body>
<div class="drag"></div>
${platform === "win32" ? windowButtons() : ""}
<main role="${role}">
${body}
</main>
</body>
</html>
`;
}

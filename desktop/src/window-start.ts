import { MAX_PENDING_LINKS } from "./deep-links.ts";

interface StartWindow {
  alive(): boolean;
  create(): void;
  reload(): void;
  show(): void;
  openLink(url: string): void;
}

export function windowStart(w: StartWindow): { open(link?: string): void; started(link?: string): void } {
  let starting = true;
  const links: string[] = [];
  return {
    open: (link) => {
      if (starting) {
        if (link) {
          if (links.length === MAX_PENDING_LINKS) links.shift();
          links.push(link);
        }
        if (w.alive()) w.show();
        return;
      }
      if (link) w.openLink(link);
      if (w.alive()) w.show();
      else w.create();
    },
    started: (link) => {
      if (!starting) return;
      starting = false;
      if (w.alive()) w.reload();
      else w.create();
      if (link) w.openLink(link);
      for (const url of links.splice(0)) w.openLink(url);
    },
  };
}

interface StartWindow {
  alive(): boolean;
  create(): void;
  show(): void;
  openLink(url: string): void;
}

type Phase = { kind: "starting"; links: readonly string[] } | { kind: "started" };

export function windowStart(w: StartWindow): { open(link?: string): void; started(link?: string): void } {
  let phase: Phase = { kind: "starting", links: [] };
  return {
    open: (link) => {
      if (phase.kind === "starting") {
        if (link) phase = { kind: "starting", links: [...phase.links, link] };
        return;
      }
      if (link) w.openLink(link);
      if (w.alive()) w.show();
      else w.create();
    },
    started: (link) => {
      if (phase.kind === "started") return;
      const links = link ? [link, ...phase.links] : phase.links;
      phase = { kind: "started" };
      w.create();
      for (const url of links) w.openLink(url);
    },
  };
}

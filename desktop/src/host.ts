import type { Shrunk } from "@kiwi/core/node/shrink-image.ts";

import type { DroppedFile, PastedImage } from "./bridge.ts";
import type { Push, Pushes } from "./calls.ts";
import type { ExternalUrl } from "./guard.ts";
import type { HostToKeys } from "./keys-server.ts";

export type AppPath = "applications" | "data" | "exe" | "logs" | "resources";

interface AppFacts {
  packaged(): boolean;
  identifier(): string;
  version(): string;
  path(name: AppPath): string;
  ready(): boolean;
  relaunch(execPath: string): void;
  onQuit(fn: () => void): void;
}

export interface Host {
  readonly app: AppFacts;
  push<P extends Push>(name: P, value: Pushes[P]): void;
  openExternal(url: ExternalUrl): Promise<void>;
  copyText(text: string): Promise<void>;
  droppedFiles(): Promise<DroppedFile[]>;
  pastedImage(): Promise<PastedImage | null>;
  shrinkImage(input: Uint8Array, limit: number): Promise<Shrunk>;
  badge(count: number): void;
  haptic(kind: "alignment" | "levelChange" | "generic"): void;
  appearance(appearance: "system" | "light" | "dark"): void;
  wallpaper(dark: boolean): Promise<Uint8Array | null>;
  wallpaperImage(dark: boolean, width: number, height: number): Promise<Uint8Array | null>;
  windowControl(action: "minimize" | "maximize" | "close"): void;
  windowMaximized(): boolean;
  accentColor(): string | null;
  showWindow(token?: string): void;
  reload(): void;
  restartToUpdate(): boolean;
  saveDownload(name: string, text: string): Promise<string>;
  chooseFolder(start: string): Promise<string | null>;
  tellKeys(m: HostToKeys): void;
}

let current: Host | null = null;

export function useHost(shell: Host): void {
  current = shell;
}

export function host(): Host {
  if (!current) throw new Error("the app's shell hasn't started");
  return current;
}

import type { Serves } from "../calls.ts";
import type { Host } from "../host.ts";
import { mutate, store } from "../store.ts";
import { checkForUpdate } from "../updater.ts";
import { isTrack, trackOf, type Track } from "../update-track.ts";

export function trackCalls(host: Host): Serves<"updateTrack" | "setUpdateTrack"> {
  return {
    updateTrack: () => trackOf(store.track, host.app.version()),
    setUpdateTrack: (to: Track) => {
      if (!isTrack(to)) throw new Error("an update track is stable or rc");
      if (trackOf(store.track, host.app.version()) === to) return to;
      mutate((s) => void (s.track = to));
      if (host.app.packaged()) void checkForUpdate();
      host.reload();
      return to;
    },
  };
}

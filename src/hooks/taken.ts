import { asOption } from "@kiwi/core/wake.ts";
import type { ChannelConfig, SeatOffered, SeatTaken, SeatTook } from "../config.ts";
import type { Unserved } from "../seats.ts";
import { mcBin } from "./self.ts";

export function takenText(lost: readonly SeatTaken[], channels: Record<string, ChannelConfig>): string | null {
  const lines = lost.flatMap((t) => {
    const ch = channels[t.alias];
    if (!ch) return [];
    return [
      `Kiwi Channels: another session in \`${t.dir}\` took your seat as ${t.as} in ${t.alias}, so you no longer hear that channel and nothing wakes you for it. To take it back, run \`${mcBin()} join ${ch.code} ${asOption(t.as)}\` from \`${t.dir}\`.`,
    ];
  });
  return lines.length ? lines.join("\n") : null;
}

export function unservedText(unserved: readonly Unserved[]): string | null {
  if (!unserved.length) return null;
  return unserved
    .map(
      (u) => `Kiwi Channels: this process holds the seat ${u.as} in ${u.alias}, but this session doesn't hear it: ${u.why}. Messages for ${u.as} won't wake you; run \`${mcBin()} status\` to check.`,
    )
    .join("\n");
}

export function passedText(offered: readonly SeatOffered[], channels: Record<string, ChannelConfig>): string | null {
  const lines = offered.flatMap((o) => {
    const ch = channels[o.alias];
    if (!ch) return [];
    return [
      `Kiwi Channels: \`${o.dir}\` has a seat as ${o.as} in ${o.alias} that no session holds now. Nothing shows this session is ${o.as} (not its session, its process or a launch naming it), so Kiwi didn't make you ${o.as}: none of that channel's messages reach you. If you are ${o.as} coming back, run \`${mcBin()} join ${ch.code} ${asOption(o.as)}\` from \`${o.dir}\`. If you were started as another agent, ignore this.`,
    ];
  });
  return lines.length ? lines.join("\n") : null;
}

function quietFor(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return hours >= 1 ? `${hours}h${minutes ? ` ${minutes}m` : ""}` : `${minutes}m`;
}

export function tookText(took: readonly SeatTook[]): string | null {
  const lines = took.map((t) => `Kiwi Channels: this session took the seat as ${t.as} in ${t.alias} from session ${t.from}, quiet for ${quietFor(t.quiet)}; that channel's wakes come to you now.`);
  return lines.length ? lines.join("\n") : null;
}

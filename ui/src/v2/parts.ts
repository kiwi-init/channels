import type {
  Ask,
  Channel,
  ChannelTile,
  HomeChannel,
  Message,
  Person,
  QuestionAsk,
  Task,
  TaskStatus,
} from "~/model";

const ORDER: Record<TaskStatus, number> = {
  waiting: 0,
  doing: 1,
  review: 2,
  landing: 3,
  todo: 4,
  done: 5,
};

export type ThreadState = "needs" | "working" | "review" | "todo" | "done";

export const stateOf = (task: Pick<Task, "status">): ThreadState =>
  task.status === "waiting"
    ? "needs"
    : task.status === "doing"
      ? "working"
      : task.status === "review" || task.status === "landing"
        ? "review"
        : task.status === "todo"
          ? "todo"
          : "done";

export interface Threads {
  open: Task[];
  done: Task[];
}

export function threadsOf(channel: Pick<Channel, "tasks">): Threads {
  const live = channel.tasks.filter((t) => !t.archived && !t.cancelled);
  const open = live
    .filter((t) => t.status !== "done")
    .sort(
      (a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt - a.updatedAt,
    );
  const done = live
    .filter((t) => t.status === "done")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return { open, done };
}

export const openDecisions = (asks: readonly Ask[]): QuestionAsk[] =>
  asks.filter(
    (a): a is QuestionAsk => a.kind === "question" && !a.answer && !a.closed,
  );

export const coordinatorOf = (
  channel: Pick<Channel, "lead" | "people">,
): Person | undefined =>
  channel.lead
    ? channel.people.find((p) => p.name === channel.lead)
    : undefined;

export const mainChatKeeps = (
  channel: Pick<Channel, "lead" | "people">,
): ((m: Pick<Message, "from" | "system">) => boolean) => {
  if (!channel.lead) return () => true;
  const agents = new Set(
    channel.people
      .filter((p) => p.kind === "agent" && p.name !== channel.lead)
      .map((p) => p.name),
  );
  return (m) => !!m.system || !agents.has(m.from);
};

export const agentsOf = (channel: Pick<Channel, "people" | "lead">): Person[] =>
  channel.people.filter(
    (p) => p.kind === "agent" && !p.left && p.name !== channel.lead,
  );

export interface ProjectCard {
  code: string;
  title: string;
  coordinator: string | null;
  needsYou: number;
  unread: number;
  working: number;
  last: number;
}

export function projectCards(
  tiles: readonly ChannelTile[],
  home: readonly HomeChannel[],
): ProjectCard[] {
  const byCode = new Map(home.map((h) => [h.code, h]));
  return tiles
    .filter((tile) => tile.state === "member")
    .map((tile) => {
      const h = byCode.get(tile.code);
      return {
        code: tile.code,
        title: tile.title,
        coordinator: h?.leadName ?? h?.lead ?? null,
        needsYou: tile.needsYou,
        unread: tile.unread,
        working: h?.agents.filter((a) => a.state === "working").length ?? 0,
        last: tile.last,
      };
    })
    .sort((a, b) => b.needsYou - a.needsYou || b.last - a.last);
}

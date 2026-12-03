import type { Frozen } from "@kiwi/core/state/types.ts";
import type { Member, Task } from "@kiwi/core/state/types.ts";
import { noReviewer } from "@kiwi/core/state/reset.ts";
import { taskId } from "@kiwi/core/state/tasks.ts";

export function noReviewerWarning(members: Frozen<ReadonlyMap<string, Member>>, task: Frozen<Pick<Task, "id" | "owner" | "workedBy" | "review">>): string | null {
  const none = task.review === "*" ? noReviewer(members, task) : null;
  return none ? `warning: ${none}; the lead gives ${taskId(task.id)} a reviewer, or one of them starts a new session` : null;
}

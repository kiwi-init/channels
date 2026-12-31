import type { GithubNote } from "../protocol.ts";
import { behind, older, prKey, reopensMerged, shaKey, stalePr, type GithubState } from "./github.ts";
import type { Frozen } from "./types.ts";

export function githubNews(g: Frozen<GithubState>, notes: readonly GithubNote[]): GithubNote[] {
  return notes.filter((i) => {
    if (i.event === "pull_request" && i.number) {
      const key = prKey(i.repo, i.number);
      const was = g.prs.get(key);
      if (stalePr(i, was) || reopensMerged(g, i, key)) return false;
      const state = i.merged ? "merged" : i.state === "closed" ? "closed" : "open";
      return !was || was.state !== state || (!!i.title && was.title !== i.title) || (state === "open" && !!i.sha && was.sha !== i.sha);
    }
    if (i.event === "issues" && i.number) {
      const was = g.issues.get(prKey(i.repo, i.number));
      if (older(i, was)) return false;
      return !was || was.state !== (i.state === "closed" ? "closed" : "open") || (!!i.title && was.title !== i.title);
    }
    if ((i.event === "check_run" || i.event === "workflow_run") && i.sha && i.name) {
      const was = g.checks.get(shaKey(i.repo, i.sha))?.get(i.name);
      return !was || (!behind(i, was) && (was.status !== i.status || was.conclusion !== i.conclusion));
    }
    return false;
  });
}

import { pidAlive } from "../src/pid.ts";
import { sessionLiveness } from "../src/up/liveness.ts";
import { windowsBootTime, windowsProcessCreated } from "../src/windows-process.ts";

const problems: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok " : "BAD"} ${what}`);
  if (!ok) problems.push(what);
};

const now = Date.now();
const boot = windowsBootTime();
const created = windowsProcessCreated(process.pid);
check(boot !== null && boot < now, `Windows says when it started (${boot === null ? "nothing" : new Date(boot).toISOString()})`);
check(created !== null && created <= now && (boot === null || created >= boot), `Windows says when this process started (${created === null ? "nothing" : new Date(created).toISOString()})`);
check(pidAlive(process.pid), "this process is alive");

const child = Bun.spawnSync([process.execPath, "-e", "0"]);
check(child.exitCode === 0, "a child process ran");
check(windowsProcessCreated(child.pid) === null, `an ended process (${child.pid}) has no start time`);

const seat = { alias: "ch", as: "x", harness: "claude" as const, session: "s", pid: process.pid };
check(sessionLiveness({ ...seat, at: Date.now() }).kind === "alive", "a seat taken by this live process is alive");
check(
  created !== null && sessionLiveness({ ...seat, at: created - 2, seen: created - 1 }).kind === "dead",
  "a seat last seen before this process started belonged to an earlier process with its number",
);
check(created !== null && sessionLiveness({ ...seat, at: created - 2, seen: Date.now() }).kind === "alive", "a seat taken before this process started and seen with it since is a resumed session");
check(sessionLiveness({ ...seat, pid: child.pid, at: Date.now() }).kind === "dead", "a seat whose process ended is dead");

if (problems.length) {
  console.error(`${problems.length} Windows liveness check(s) failed`);
  process.exit(1);
}

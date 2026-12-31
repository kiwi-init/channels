import { availableParallelism } from "node:os";

const args = process.argv.slice(2);
const jIdx = args.indexOf("-j");
const limit = Math.max(1, Number(jIdx >= 0 ? args[jIdx + 1] : process.env.CI_PARALLEL_JOBS) || Math.min(4, availableParallelism()));
const raw = await new Response(Bun.stdin.stream()).text();
const tasks = raw
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l.length > 0 && !l.startsWith("#"));

if (!tasks.length) process.exit(0);

interface Result {
  cmd: string;
  code: number;
  ms: number;
  out: string;
}

const results: Result[] = [];
let next = 0;

async function runOne(cmd: string): Promise<Result> {
  console.log(`started ${cmd}`);
  const t0 = performance.now();
  const proc = Bun.spawn(["bash", "-eo", "pipefail", "-c", cmd], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const ms = Math.round(performance.now() - t0);
  const out = `${stdout}${stderr}`.trimEnd();
  const sec = (ms / 1000).toFixed(1);
  if (code === 0) {
    console.log(`::group::✓ [${sec}s] ${cmd}`);
    if (out) console.log(out);
    console.log("::endgroup::");
  } else {
    console.error(`::error::✗ [${sec}s] (exit ${code}) ${cmd}`);
    if (out) console.error(out);
  }
  return { cmd, code, ms, out };
}

await Promise.all(
  Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const cmd = tasks[next++]!;
      results.push(await runOne(cmd));
    }
  }),
);

const failed = results.filter((r) => r.code !== 0);
const wallSummary = results
  .toSorted((a, b) => b.ms - a.ms)
  .slice(0, 8)
  .map((r) => `  ${(r.ms / 1000).toFixed(1).padStart(5)}s ${r.code === 0 ? "ok  " : "FAIL"} ${r.cmd}`)
  .join("\n");
console.log(`\n${results.length - failed.length}/${results.length} passed (concurrency ${limit}); slowest:\n${wallSummary}`);
if (failed.length) {
  console.error(`\n${failed.length} failed:\n${failed.map((r) => `  exit ${r.code}: ${r.cmd}`).join("\n")}`);
  process.exit(1);
}

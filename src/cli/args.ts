import { parseArgs } from "node:util";
import { IDENTITY_ARG, selfIdentity } from "../hooks.ts";
import { QUERY_ARG } from "../query-arg.ts";
import { COMMANDS } from "./commands.ts";
import { hasHelp } from "./help.ts";

if (process.argv[2] === IDENTITY_ARG && process.argv.length === 3) {
  const identity = selfIdentity();
  if (identity === null) process.exit(1);
  process.stdout.write(`${identity}\n`);
  process.exit(0);
}

export const queryWorker = process.argv[2] === QUERY_ARG && process.argv.length === 3;

const isRelay = process.argv[2] === "relay";
const raw = process.argv.slice(2);
const isTaskAdd = raw.some((a, i) => a === "task" && raw[i + 1] === "add");
const isTaskStep = raw.some((a, i) => a === "task" && (raw[i + 1] === "landed" || raw[i + 1] === "steps"));
const stepNamed = (a: string): string => (a === "--step" ? "--step-id" : a.startsWith("--step=") ? `--step-id=${a.slice(7)}` : a);
const argv = isTaskAdd ? raw.map((a) => (a === "--ask" ? "--re" : a.startsWith("--ask=") ? `--re=${a.slice(6)}` : a)) : isTaskStep ? raw.map(stepNamed) : raw;
const OPTION_TOKEN = /^(-[A-Za-z]+|--[A-Za-z][\w-]*(=[\s\S]*)?)$/;
const texts = new Map<string, string>();
const shielded = (isRelay ? ["relay"] : argv).map((a, i) => {
  if (a.length < 2 || !a.startsWith("-") || a === "--" || OPTION_TOKEN.test(a)) return a;
  const stand = `\u0000${i}`;
  texts.set(stand, a);
  return stand;
});
const back = (v: string): string => texts.get(v) ?? v;
function parse() {
  try {
    return parseArgs({
      args: shielded,
      allowPositionals: true,
      tokens: true,
      options: {
        channel: { type: "string", short: "c" },
        as: { type: "string" },
        nick: { type: "string" },
        quiet: { type: "boolean" },
        here: { type: "boolean" },
        role: { type: "string" },
        about: { type: "string" },
        relay: { type: "string" },
        code: { type: "string" },
        to: { type: "string" },
        kind: { type: "string" },
        re: { type: "string" },
        webhook: { type: "string" },
        secret: { type: "string" },
        image: { type: "string", multiple: true },
        attach: { type: "string", multiple: true },
        option: { type: "string", multiple: true },
        holds: { type: "string", multiple: true },
        check: { type: "string" },
        decider: { type: "string" },
        artifact: { type: "string" },
        replaces: { type: "string" },
        close: { type: "string" },
        step: { type: "boolean" },
        also: { type: "boolean" },
        area: { type: "string" },
        do: { type: "string", multiple: true },
        run: { type: "string", multiple: true },
        expect: { type: "string" },
        link: { type: "string", multiple: true },
        why: { type: "string" },
        "needs-person": { type: "string" },
        result: { type: "string" },
        wait: { type: "string" },
        handoff: { type: "string" },
        vendor: { type: "string" },
        expires: { type: "string" },
        reveal: { type: "boolean" },
        raw: { type: "boolean" },
        list: { type: "boolean" },
        owner: { type: "string" },
        after: { type: "string" },
        detail: { type: "string" },
        body: { type: "string" },
        title: { type: "string" },
        goal: { type: "string" },
        issue: { type: "string" },
        from: { type: "string" },
        ttl: { type: "string" },
        label: { type: "string" },
        user: { type: "string" },
        fingerprint: { type: "string" },
        note: { type: "string" },
        on: { type: "string" },
        undo: { type: "boolean" },
        file: { type: "string" },
        at: { type: "string" },
        commit: { type: "string" },
        onto: { type: "string" },
        round: { type: "string" },
        runs: { type: "string" },
        started: { type: "string" },
        mine: { type: "boolean" },
        "for-me": { type: "boolean" },
        chat: { type: "boolean" },
        thread: { type: "string" },
        all: { type: "boolean" },
        global: { type: "boolean" },
        fresh: { type: "boolean" },
        until: { type: "string" },
        end: { type: "boolean" },
        stale: { type: "boolean" },
        first: { type: "boolean" },
        json: { type: "boolean" },
        revive: { type: "boolean" },
        stop: { type: "boolean" },
        switch: { type: "string" },
        schema: { type: "boolean" },
        listen: { type: "boolean" },
        timeout: { type: "string" },
        yes: { type: "boolean", short: "y" },
        clear: { type: "boolean" },
        append: { type: "string" },
        when: { type: "string" },
        tz: { type: "string" },
        pause: { type: "boolean" },
        resume: { type: "boolean" },
        force: { type: "boolean" },
        new: { type: "boolean" },
        needs: { type: "string" },
        "needs-you": { type: "boolean" },
        review: { type: "string" },
        then: { type: "string", multiple: true },
        by: { type: "string", multiple: true },
        before: { type: "string" },
        answered: { type: "string", multiple: true },
        "step-id": { type: "string" },
        lander: { type: "string" },
        once: { type: "boolean" },
        now: { type: "boolean" },
        ask: { type: "boolean" },
        escalate: { type: "boolean" },
        task: { type: "string" },
        dm: { type: "string" },
        main: { type: "boolean" },
        model: { type: "string" },
        effort: { type: "string" },
        permission: { type: "string" },
        context: { type: "string" },
        harness: { type: "string" },
        persona: { type: "string" },
        invite: { type: "string" },
        folder: { type: "string" },
        tools: { type: "string" },
        stay: { type: "boolean" },
        start: { type: "boolean" },
        room: { type: "string" },
        server: { type: "string" },
        session: { type: "string" },
        pid: { type: "string" },
        block: { type: "string" },
        seat: { type: "string" },
        only: { type: "string", multiple: true },
        "dry-run": { type: "boolean" },
        "bind-timeout": { type: "string" },
        "answer-wait": { type: "string" },
        report: { type: "string" },
        reports: { type: "string" },
        "set-launcher": { type: "string" },
        pane: { type: "boolean" },
        redeem: { type: "string" },
        since: { type: "string" },
        n: { type: "string", short: "n" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    // A typo'd or unknown flag is the person's mistake, not a crash: one line and exit 2, never a stack.
    const e = err as Error & { code?: string };
    if (!e.code?.startsWith("ERR_PARSE_ARGS")) throw err;
    const unknown = /^Unknown option '([^']+)'/.exec(e.message);
    const command = process.argv.slice(2).find((a) => COMMANDS.has(a) && hasHelp(a, (word) => COMMANDS.has(word)));
    process.stderr.write(`kiwi: ${unknown ? `unknown option ${back(unknown[1]!)}` : (e.message.split(". ")[0] ?? e.message)}; \`kiwi help${command ? ` ${command}` : ""}\` lists the options\n`);
    process.exit(2);
  }
}
const parsed = parse();

const values = Object.fromEntries(Object.entries(parsed.values).map(([k, v]) => [k, typeof v === "string" ? back(v) : Array.isArray(v) ? v.map(back) : v])) as typeof parsed.values;
const given: ReadonlySet<string> = new Set(Object.entries(values).flatMap(([k, v]) => (v === undefined ? [] : [k])));
const read = new Set<string>();
export const opt = new Proxy(values, {
  get(target, key, receiver) {
    if (typeof key === "string") read.add(key);
    return Reflect.get(target, key, receiver);
  },
});
export const args = parsed.positionals.map(back);

export const optionsInOrder: readonly { name: string; value: string }[] = parsed.tokens.flatMap((t) =>
  t.kind === "option" && typeof t.value === "string" ? [{ name: t.name, value: back(t.value) }] : [],
);

export function ignoredOptions(): string[] {
  return [...given].filter((k) => !read.has(k));
}

export function unexpectedOptions(allowed: readonly string[]): string[] {
  return [...given].filter((k) => !allowed.includes(k));
}

import { describe, expect, test } from "bun:test";

import { troubleText } from "../desktop/src/keys-trouble.ts";

const thrown = (message: string, ...frames: string[]): Error => {
  const e = new Error(message);
  e.stack = [`Error: ${message}`, ...frames].join("\n");
  return e;
};

const KEY = "AB12cd34/EF56gh78/IJ90kl12+MN34op56=";
const part = (o: object): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const HEAD = part({ alg: "none", typ: "JWT" });
const PAYLOAD = part({ sub: "ana" });
const TOKEN = `${HEAD}.${PAYLOAD}.made-up-signature`;

describe("what the keys process writes to the log about an error (T3026)", () => {
  test("a key with a slash in it is masked on a line that starts like a stack line", () => {
    const said = troubleText(thrown("boom", `    at ${KEY}`, `    at open ${KEY} (/app/keys.js:3:7)`));
    expect(said).toBe("Error: boom\n    at …\n    at open … (/app/keys.js:3:7)");
  });

  test("a sign-in token is masked whole, its short middle part too", () => {
    expect(PAYLOAD.length).toBeLessThan(20);
    const said = troubleText(thrown(`refused ${TOKEN} by the relay`, `    at ${TOKEN}`, `    at send (https://x.test/${TOKEN}/a.js:1:2)`));
    expect(said).not.toContain(HEAD);
    expect(said).not.toContain(PAYLOAD);
    expect(said).toContain("Error: refused … by the relay\n    at …\n");
  });

  test("the place in the code stays readable, on every system", () => {
    const frames = [
      "    at open (/home/ana/app/resources/desktop/dist/keys.js:12:34)",
      "    at async run (file:///opt/channels/resources/app/keys.js:5:6)",
      "    at C:\\Users\\ana\\AppData\\Local\\Channels\\keys.js:7:8",
      "    at Array.map (<anonymous>)",
      "    at native",
    ];
    expect(troubleText(thrown("boom", ...frames))).toBe(["Error: boom", ...frames].join("\n"));
  });

  test("a place on a line that ends the Windows way stays readable, and a key there is masked", () => {
    const e = new Error("boom");
    const frame = "    at async open (file:///C:/Program Files/Channels/resources/app/keys.js:5:6)";
    e.stack = ["Error: boom", frame, `    at ${KEY}`, "    at native"].join("\r\n");
    expect(troubleText(e)).toBe(["Error: boom", frame, "    at …", "    at native"].join("\n"));
  });

  test("a place inside Node stays readable, and a key that looks like one is masked", () => {
    const frames = ["    at node:internal/main/run_main_module:36:49", "    at async load (node:internal/modules/esm/loader:639:26)", "    at connect (node:internal/http2/core:12:3)"];
    expect(troubleText(thrown("boom", ...frames))).toBe(["Error: boom", ...frames].join("\n"));
    expect(troubleText(thrown("boom", "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)"))).toBe("Error: boom\n    at … (node:internal/process/task_queues:95:5)");
    expect(troubleText(thrown("boom", `    at node:${KEY}:1:2`))).toBe("Error: boom\n    at node:…:1:2");
  });
});

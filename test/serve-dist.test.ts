import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveDist } from "../scripts/serve-dist.ts";

const top = mkdtempSync(join(tmpdir(), "kiwi-serve-dist-"));
const dist = join(top, "dist");
mkdirSync(join(dist, "assets"), { recursive: true });
writeFileSync(join(dist, "index.html"), "<!doctype html>app");
writeFileSync(join(dist, "assets", "a.js"), "js");
writeFileSync(join(top, "secret.txt"), "outside");
const server = serveDist(dist);
const base = `http://127.0.0.1:${server.port}`;
const get = async (path: string) => {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, text: await res.text() };
};

afterAll(() => {
  void server.stop(true);
  rmSync(top, { recursive: true, force: true });
});

describe("the UI checks serve a built folder the way the app does", () => {
  test("a page path is the app, a file is itself, a missing file is a 404", async () => {
    expect(await get("/")).toEqual({ status: 200, text: "<!doctype html>app" });
    expect(await get("/settings/appearance")).toEqual({ status: 200, text: "<!doctype html>app" });
    expect(await get("/assets/a.js")).toEqual({ status: 200, text: "js" });
    expect((await get("/assets/gone.js")).status).toBe(404);
  });

  test("nothing outside the folder is served, however the path is spelled", async () => {
    for (const path of ["/..%2Fsecret.txt", "/assets/..%2F..%2Fsecret.txt", "/%2e%2e/secret.txt", "/%E0%A4%A.txt"]) expect([path, (await get(path)).status]).toEqual([path, 404]);
  });
});

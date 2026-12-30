import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { carriedLine, carriedOf, carriedPartOf } from "../desktop/src/old-page-carry.ts";
import { settingsIn } from "../desktop/src/old-page-in.ts";
import { copyChromium, markStart, oldPlaces, partsLeft, readWebkit, type OpenFile } from "../desktop/src/old-page.ts";
import type { SqlValue } from "../desktop/src/sqlite.ts";
import { webkitValue } from "../desktop/src/webkit-value.ts";

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-old-page-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const open: OpenFile = (file) => {
  const db = new Database(file);
  return {
    exec: (text) => void db.run(text),
    prepare: (text) => {
      const st = db.query(text);
      return {
        run: (...p: SqlValue[]) => void st.run(...p),
        get: <T>(...p: SqlValue[]) => st.get(...p) as T | null,
        all: <T>(...p: SqlValue[]) => st.all(...p) as T[],
      };
    },
    serialize: () => db.serialize(),
    close: () => db.close(),
  };
};

const long = "x".repeat(300);
const THREE = `10000000020200008061740A00B0477976B679420500008066696C657301030000000000000002040000806E616D651005000080612E706E67040000806D696D651009000080696D6167652F706E670400008064617461100C0000806956424F5277304B47676F3DFFFFFFFF0100000002FEFFFFFF0210060000003B75CF502E0070006E006700FEFFFFFF0410FEFFFFFF05FEFFFFFF06102C010080${Buffer.from(long).toString("hex")}FFFFFFFF0200000002FEFFFFFF02100100008078FEFFFFFF0411FEFFFFFF0611FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF`;
const ONE =
  "10000000020500008066696C657301010000000000000002040000806E616D65100100008062040000806D696D651009000080696D6167652F706E670400008064617461100400008041413D3DFFFFFFFFFFFFFFFFFFFFFFFF0200008061740507000000FFFFFFFF";
const THREE_KEY = "00601000000072006F006F006D003A007B0022006B0022003A002200E900E56522007D003A00";
const ONE_KEY = "006003000000740077006F00";
const three = {
  at: 1766966400123,
  files: [
    { name: "a.png", mime: "image/png", data: "iVBORw0KGgo=" },
    { name: "画像.png", mime: "image/png", data: long },
    { name: "x", mime: "", data: "" },
  ],
};
const one = { files: [{ name: "b", mime: "image/png", data: "AA==" }], at: 7 };

const utf16 = (s: string): Buffer => Buffer.from(s, "utf16le");
const origin = (scheme: string, host: string): Buffer =>
  Buffer.concat([Buffer.from([scheme.length, 0, 0, 0, 1]), Buffer.from(scheme), Buffer.from([host.length, 0, 0, 0, 1]), Buffer.from(host), Buffer.from([0])]);

function webkitStore(
  settings: Record<string, string>,
  images: [string, string][] = [],
  from = origin("views", "internal"),
  name: Buffer | string = utf16("kiwi-drafts"),
): { dir: string; settings: string; images: string } {
  const dir = temp();
  const at = join(dir, "Origins", "h", "h");
  mkdirSync(join(at, "LocalStorage"), { recursive: true });
  mkdirSync(join(at, "IndexedDB", "d"), { recursive: true });
  writeFileSync(join(at, "origin"), from);
  const files = { dir, settings: join(at, "LocalStorage", "localstorage.sqlite3"), images: join(at, "IndexedDB", "d", "IndexedDB.sqlite3") };
  const s = new Database(files.settings);
  s.run("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB NOT NULL ON CONFLICT FAIL)");
  for (const [k, v] of Object.entries(settings)) s.run("INSERT INTO ItemTable VALUES (?, ?)", [k, utf16(v)]);
  s.close();
  const i = new Database(files.images);
  i.run("CREATE TABLE IDBDatabaseInfo (key TEXT, value TEXT)");
  i.run("CREATE TABLE ObjectStoreInfo (id INTEGER, name TEXT)");
  i.run("CREATE TABLE Records (objectStoreID INTEGER, key TEXT, value)");
  i.run("INSERT INTO IDBDatabaseInfo VALUES ('DatabaseName', ?)", [name]);
  i.run("INSERT INTO ObjectStoreInfo VALUES (1, 'files')");
  for (const [k, v] of images) i.run("INSERT INTO Records VALUES (1, ?, ?)", [Buffer.from(k, "hex"), Buffer.from(v, "hex")]);
  i.close();
  return files;
}

const both = ["settings", "images"] as const;

describe("the older app's page storage", () => {
  test("is where the released app kept it on each system", () => {
    const at = (platform: NodeJS.Platform, env = {}): string[] => oldPlaces("com.example.app", "stable", platform, "/home/ana", env).map((p) => `${p.engine} ${p.dir.replaceAll("\\", "/")}`);
    expect(at("darwin")).toEqual([
      "webkit /home/ana/Library/WebKit/com.example.app/WebsiteDataStore/37a8eec1-ce19-687d-132f-e29051dca629",
      "webkit /home/ana/Library/WebKit/com.example.app/WebsiteData/Default",
    ]);
    expect(at("linux", { XDG_DATA_HOME: "/elsewhere" })).toEqual(["webkit /home/ana/.local/share/com.example.app/stable/WebKit/Partitions/default"]);
    expect(at("win32", { LOCALAPPDATA: "/local" })).toEqual(["chromium /local/com.example.app/stable/WebView2/Partitions/default/EBWebView/Default"]);
  });

  test("gives its settings, drafts and images, and stays as it was", () => {
    const settings = { "kiwi:drafts": '{"a":"olá 日本 👋"}', "ui.prefs": '{"muted":["x"]}', empty: "" };
    const store = webkitStore(settings, [
      [THREE_KEY, THREE],
      [ONE_KEY, ONE],
    ]);
    const before = [store.settings, store.images].map((f) => readFileSync(f));
    const scratch = temp();
    const read = readWebkit(open, store.dir, scratch, both);
    expect(Object.fromEntries(read.settings)).toEqual(settings);
    expect(Object.fromEntries(read.images)).toEqual({ 'room:{"k":"é日"}:': three, two: one });
    expect({ done: read.done, problems: read.problems }).toEqual({ done: ["settings", "images"], problems: [] });
    expect([store.settings, store.images].map((f) => readFileSync(f))).toEqual(before);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("in WebKitGTK's older layout gives the same, and another page's stays out", () => {
    const from = webkitStore({ "ui.language": "ja" }, [[ONE_KEY, ONE]]);
    const other = webkitStore({ other: "1" }, [[THREE_KEY, THREE]]);
    const dir = temp();
    const put = (file: string, at: string[]): void => {
      mkdirSync(join(dir, ...at.slice(0, -1)), { recursive: true });
      copyFileSync(file, join(dir, ...at));
    };
    put(from.settings, ["localstorage", "views_internal_0.localstorage"]);
    put(other.settings, ["localstorage", "https_example.com_0.localstorage"]);
    put(from.images, ["databases", "indexeddb", "v1", "views_internal_0", "d", "IndexedDB.sqlite3"]);
    put(other.images, ["databases", "indexeddb", "v1", "https_example.com_0", "d", "IndexedDB.sqlite3"]);
    const read = readWebkit(open, dir, temp(), both);
    expect({ settings: read.settings, images: read.images }).toEqual({ settings: [["ui.language", "ja"]], images: [["two", one]] });
  });

  test("from a WebKit that names its databases in plain text gives its images too", () => {
    const store = webkitStore({}, [[ONE_KEY, ONE]], undefined, "kiwi-drafts");
    expect(readWebkit(open, store.dir, temp(), ["images"]).images).toEqual([["two", one]]);
  });

  test("still being written is read with what its log holds", () => {
    const store = webkitStore({});
    const live = new Database(store.settings);
    live.run("PRAGMA journal_mode = WAL");
    live.run("INSERT INTO ItemTable VALUES ('ui.language', ?)", [utf16("ja")]);
    expect(readWebkit(open, store.dir, temp(), ["settings"]).settings).toEqual([["ui.language", "ja"]]);
    live.close();
  });

  test("of another page is left alone", () => {
    const store = webkitStore({ a: "1" }, [], origin("https", "example.com"));
    expect(readWebkit(open, store.dir, temp(), both).settings).toEqual([]);
  });

  test("with damaged settings still gives the images, and says so without their text", () => {
    const store = webkitStore({ "kiwi:drafts": "private words" }, [
      [ONE_KEY, ONE],
      [THREE_KEY, THREE.slice(0, 60)],
    ]);
    writeFileSync(store.settings, "private words, not a database".repeat(200));
    const read = readWebkit(open, store.dir, temp(), both);
    expect(read.images).toEqual([["two", one]]);
    expect(read.done).toEqual(["settings", "images"]);
    expect(read.problems).toHaveLength(2);
    expect(read.problems[0]).toStartWith("the old settings can't be read (");
    expect(read.problems[1]).toBe("the images of 1 old drafts can't be read");
    expect(read.problems.join()).not.toContain("private");
  });

  test("that is locked is tried again at the next start", () => {
    const store = webkitStore({ a: "1" });
    const locked: OpenFile = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    const read = readWebkit(locked, store.dir, temp(), both);
    expect({ done: read.done, settings: read.settings }).toEqual({ done: [], settings: [] });
    expect(read.problems[0]).toContain("the next start tries again");
  });

  test("of WebView2 is copied without its lock and only our page's images", () => {
    const dir = temp();
    const to = temp();
    for (const f of [
      "Local Storage/leveldb/1.log",
      "Local Storage/leveldb/LOCK",
      "IndexedDB/views_internal_0.indexeddb.leveldb/1.log",
      "IndexedDB/https_example.com_0.indexeddb.leveldb/1.log",
      "Cookies",
    ]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "x");
    }
    expect(copyChromium(dir, to, both)).toEqual({ done: ["settings", "images"], problems: [] });
    expect(readdirSync(join(to, "Local Storage", "leveldb"))).toEqual(["1.log"]);
    expect(readdirSync(join(to, "IndexedDB"))).toEqual(["views_internal_0.indexeddb.leveldb"]);
    expect(existsSync(join(to, "Cookies"))).toBe(false);
  });

  test("comes over once, each part on its own", () => {
    const dir = temp();
    expect(partsLeft(dir)).toEqual(["settings", "images"]);
    markStart(dir, { done: ["settings"], again: false });
    expect(partsLeft(dir)).toEqual(["images"]);
    markStart(dir, { done: ["images"], again: false });
    expect(partsLeft(dir)).toEqual([]);
    writeFileSync(join(dir, "old-page.json"), "{");
    expect(partsLeft(dir)).toEqual(["settings", "images"]);
  });

  test("that is slow to read is tried at three starts, then left alone", () => {
    const dir = temp();
    markStart(dir, { done: ["settings"], again: true });
    markStart(dir, { done: [], again: true });
    expect(partsLeft(dir)).toEqual(["images"]);
    markStart(dir, { done: [], again: true });
    expect(partsLeft(dir)).toEqual([]);
  });
});

describe("what comes over", () => {
  test("never replaces a value this app has, even an empty one, and a full storage stops only what doesn't fit", () => {
    const shelf = new Map([["ui.prefs", ""]]);
    const got = settingsIn(
      {
        getItem: (k) => shelf.get(k) ?? null,
        setItem: (k, v) => {
          if (v.length > 5) throw new Error("full");
          shelf.set(k, v);
        },
      },
      [
        ["ui.prefs", "old"],
        ["big", "123456"],
        ["ui.language", "ja"],
      ],
    );
    expect(got).toEqual({ brought: ["ui.language"], kept: 1, refused: 1 });
    expect([...shelf]).toEqual([
      ["ui.prefs", ""],
      ["ui.language", "ja"],
    ]);
  });

  test("joins the drafts already here, and the one here wins where both have one", () => {
    const shelf = new Map([
      ["kiwi:drafts", '{"b":"new b"}'],
      ["kiwi:stash", "{}"],
    ]);
    const got = settingsIn({ getItem: (k) => shelf.get(k) ?? null, setItem: (k, v) => void shelf.set(k, v) }, [
      ["kiwi:drafts", '{"a":"old a","b":"old b"}'],
      ["kiwi:stash", "not json"],
    ]);
    expect(got).toEqual({ brought: ["kiwi:drafts"], kept: 1, refused: 0 });
    expect([...shelf]).toEqual([
      ["kiwi:drafts", '{"a":"old a","b":"new b"}'],
      ["kiwi:stash", "{}"],
    ]);
  });

  test("is logged by count and by known names only", () => {
    const line = carriedLine({ settings: { brought: ["kiwi:drafts", "ui.prefs", "mc.icon.secret-code"], kept: 2, refused: 0 } });
    expect(line).toBe("the older app's page storage: 3 saved values came over, 2 left as they were here (with its text drafts, settings)");
    expect(carriedLine({ images: { brought: 1, kept: 0, refused: 2 } })).toBe("the older app's page storage: 1 drafts' images came over, 2 refused by the page's storage");
  });

  test("is checked on both sides of the bridge", () => {
    expect(carriedOf(null)).toBeNull();
    expect(
      carriedOf({
        settings: [["a", "1"], ["b", 2], "c"],
        images: [
          ["k", one],
          [1, one],
        ],
      }),
    ).toEqual({ settings: [["a", "1"]], images: [["k", one]] });
    expect(carriedPartOf({ settings: 1 })).toBeNull();
    expect(carriedPartOf({ settings: { brought: ["a", 1], kept: -1 } })).toEqual({ settings: { brought: ["a"], kept: 0, refused: 0 } });
    expect(carriedPartOf({ images: { brought: 2 } })).toEqual({ images: { brought: 2, kept: 0, refused: 0 } });
  });
});

test("a WebKit value that is cut short or of another kind is refused, never guessed", () => {
  const whole = Buffer.from(THREE, "hex");
  for (let n = 0; n < whole.length; n += 7) expect(() => webkitValue(whole.subarray(0, n))).toThrow();
  expect(() => webkitValue(Buffer.from("100000000B0000000000000000", "hex"))).toThrow("a kind of value this can't read: 11");
});

test("a WebKit value from before lists could name fields is read too", () => {
  const older = `0E${ONE.slice(2).replace("FFFFFFFFFFFFFFFFFFFFFFFF", "FFFFFFFFFFFFFFFF")}`;
  expect(webkitValue(Buffer.from(older, "hex"))).toEqual(one);
});

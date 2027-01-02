import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readyMark, STORE_FILE, unseal } from "../../src/store-v2.ts";

const OUT = "/tmp/out";
const HOME = "/tmp/home";
const DATA = join(HOME, "data");
const STORE = join(DATA, STORE_FILE);
const PASSWORD = "made-up";
const PORT = 9333;
const WINDOW_MS = 20_000;
const WALLET_SAVES_MS = 6_000;
const APP = "/app/channels";
const APP_RUNS = `^${APP} `;
const OLD_APP = "kiwi-desktop";
const CLASSIC_WALLET = { x: 136, y: 141 };

const part = process.argv[2];
const kde = part !== "gnome-cancelled";
const env: Record<string, string> = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME,
  DISPLAY: ":9",
  XDG_RUNTIME_DIR: "/tmp/run",
  DBUS_SESSION_BUS_ADDRESS: process.env["DBUS_SESSION_BUS_ADDRESS"] ?? "",
  GTK_A11Y: "none",
  QT_QPA_PLATFORM: "xcb",
  KIWI_EL_DATA: DATA,
  ...(kde ? { XDG_CURRENT_DESKTOP: "KDE", KDE_SESSION_VERSION: "6" } : {}),
};

function start(cmd: string[], input?: string): Bun.Subprocess {
  const log = openSync(join(OUT, `${cmd[0]?.split("/").at(-1)}.log`), "a");
  return Bun.spawn(cmd, { env, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: log, stderr: log });
}

async function run(cmd: string[], input?: string): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { env, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [said, erred, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (erred) appendFileSync(join(OUT, "commands.log"), `${cmd.join(" ")}\n${erred}\n`);
  return { code, out: said };
}

async function until<T>(what: string, look: () => Promise<T | null> | T | null, ms: number = WINDOW_MS): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const now = await look();
    if (now !== null) return now;
    if (Date.now() > end) throw new Error(`not so after ${ms / 1000} s: ${what}`);
    await Bun.sleep(100);
  }
}

let pictures = 0;
const picture = (name: string) => run(["import", "-window", "root", join(OUT, `${++pictures}-${name}.png`)]);

function expect(what: string, ok: boolean, detail = ""): void {
  if (!ok) throw new Error(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`ok    ${what}`);
}

async function asking(): Promise<string | null> {
  const found = await run(["xdotool", "search", "--onlyvisible", "--class", "ksecretd|kwalletd6|gcr-prompter"]);
  return found.out.trim().split("\n").at(-1) || null;
}

async function asked(name: string): Promise<string> {
  const id = await until(`the keyring asks (${name})`, asking);
  await run(["xdotool", "windowactivate", "--sync", id]);
  await Bun.sleep(700);
  await picture(name);
  return id;
}

const gone = (id: string) => until("the keyring's window closes", async () => ((await asking()) === id ? null : true));
const key = (name: string) => run(["xdotool", "key", name]);
const type = (text: string) => run(["xdotool", "type", text]);

async function unlock(name: string): Promise<void> {
  const id = await asked(name);
  await type(PASSWORD);
  await key("Return");
  await gone(id);
}

async function makeWallet(): Promise<void> {
  const wizard = await asked("new-wallet");
  await run(["xdotool", "mousemove", "--window", wizard, String(CLASSIC_WALLET.x), String(CLASSIC_WALLET.y), "click", "1"]);
  await key("Return");
  await gone(wizard);
  const password = await asked("new-password");
  await type(PASSWORD);
  await key("Tab");
  await type(PASSWORD);
  await key("Return");
  await gone(password);
}

const WALLETS = join(HOME, ".local", "share", "kwalletd");
const walletAt = (): number =>
  Math.max(
    ...readdirSync(WALLETS)
      .filter((f) => f.endsWith(".kwl"))
      .map((f) => statSync(join(WALLETS, f)).mtimeMs),
  );

async function walletSaved(): Promise<void> {
  await Bun.sleep(WALLET_SAVES_MS);
  await until("the wallet has saved its file", () => (Date.now() - walletAt() > 1_000 ? true : null));
}

let keyring: Bun.Subprocess | null = null;

const onBus = async (name: string): Promise<string> =>
  (await run(["dbus-send", "--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", name])).out;

async function startKeyring(unlocked: boolean): Promise<void> {
  if (keyring) {
    if (kde) await walletSaved();
    keyring.kill();
    await keyring.exited;
  }
  if (kde) keyring = start(["ksecretd"]);
  else keyring = start(["gnome-keyring-daemon", "--foreground", "--components=secrets", ...(unlocked ? ["--unlock"] : [])], unlocked ? PASSWORD : undefined);
  await until("the keyring is on the bus", async () => ((await onBus("string:org.freedesktop.secrets")).includes("boolean true") ? true : null));
}

const startApp = () => start([APP, "--no-sandbox", `--remote-debugging-port=${PORT}`]);

async function inPage(expression: string): Promise<unknown> {
  const pages = (await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json())) as { type: string; webSocketDebuggerUrl: string }[];
  const page = pages.find((p) => p.type === "page");
  if (!page) return null;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error("the page didn't answer")), 3_000);
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
      socket.onerror = () => fail(new Error("the page's debugger closed"));
      socket.onmessage = (e) => {
        clearTimeout(timer);
        done((JSON.parse(String(e.data)) as { result?: { result?: { value?: unknown } } }).result?.result?.value ?? null);
      };
    });
  } finally {
    socket.close();
  }
}

const look = (expression: string) =>
  inPage(expression).catch(() => {
    // The app is still starting or is between two starts: the next look asks again.
    return null;
  });

async function appOpens(name: string): Promise<void> {
  await until(`the app opens (${name})`, async () => ((await look(`!document.querySelector("main[role]") && !!document.querySelector("#root")?.childElementCount`)) === true ? true : null));
  await picture(name);
}

async function quitApp(): Promise<void> {
  await run(["pkill", "-TERM", "-o", "-f", APP_RUNS]);
  await until("the app quits", async () => ((await run(["pgrep", "-f", APP_RUNS])).code === 1 ? true : null));
}

const held = async (account: string): Promise<string | null> => {
  const found = await run(["secret-tool", "lookup", "service", "Channels", "account", account]);
  return found.code === 0 ? found.out : null;
};

interface Kept {
  key: string;
  json: string;
  bytes: Buffer;
}

async function kept(): Promise<Kept> {
  const storeKey = await held("store-key");
  if (storeKey === null) throw new Error("the keyring holds no store key");
  if ((await held("store-key-ready")) !== readyMark(storeKey)) throw new Error("the keyring's store key isn't marked ready");
  const bytes = readFileSync(STORE);
  return { key: storeKey, json: unseal(bytes, Buffer.from(storeKey, "base64")), bytes };
}

const same = (a: Kept, b: Kept): boolean => a.key === b.key && a.json === b.json;

async function cancelled(): Promise<void> {
  await startKeyring(true);
  startApp();
  if (kde) await makeWallet();
  await appOpens("first-start");
  await quitApp();
  const first = await kept();
  console.log("ok    a first start makes a store sealed under a key the keyring holds");

  startApp();
  await appOpens("second-start");
  await quitApp();
  expect("the next start opens the same store with the same key", same(first, await kept()));

  const before = readFileSync(STORE);
  await startKeyring(false);
  startApp();
  const prompt = await asked("locked");
  await key("Escape");
  await gone(prompt);
  const says = await until("the page with Try again", async () => {
    const text = await look(`document.querySelector("main[role=alert]")?.innerText ?? null`);
    return typeof text === "string" ? text : null;
  });
  await picture("cancelled");
  expect("a cancelled window leads to the page that says to unlock and ask again", says.includes("Unlock your keyring, then ask again.") && says.includes("Try again"), says);
  expect("the store's file is the same, byte for byte", readFileSync(STORE).equals(before) && readFileSync(`${STORE}.bak`).equals(before));

  await run(["xdotool", "search", "--onlyvisible", "--name", "^Channels$", "windowactivate", "--sync"]);
  await key("Tab");
  await key("Return");
  await unlock("asked-again");
  await appOpens("opened");
  await quitApp();
  expect("Try again and the password open the same store with the same key", same(first, await kept()));
}

const wallet = async (method: string, ...args: string[]): Promise<string> => {
  const sent = await run(["dbus-send", "--session", "--print-reply", "--reply-timeout=25000", "--dest=org.kde.kwalletd6", "/modules/kwalletd6", `org.kde.KWallet.${method}`, ...args]);
  if (sent.code !== 0) throw new Error(`the wallet didn't take ${method}`);
  return (
    /^\s+(?:string "(.*)"|\w+ (\S+))\s*$/m
      .exec(sent.out)
      ?.slice(1)
      .find((v) => v !== undefined) ?? ""
  );
};

async function older(): Promise<void> {
  const password = randomBytes(16).toString("base64");
  const old = { relayUrl: "https://old.example", channels: [] };
  const cipher = createCipheriv("aes-128-cbc", pbkdf2Sync(password, "saltysalt", 1, 16, "sha1"), Buffer.alloc(16, 0x20));
  const sealed = Buffer.concat([Buffer.from("v11"), cipher.update(JSON.stringify(old), "utf8"), cipher.final()]);
  const file = join(HOME, ".config", OLD_APP, "kiwi-store.bin");
  mkdirSync(join(HOME, ".config", OLD_APP), { recursive: true });
  writeFileSync(file, sealed);

  await startKeyring(true);
  const name = await wallet("networkWallet");
  const open = () => wallet("open", `string:${name}`, "int64:0", `string:${OLD_APP}`);
  const making = open();
  await makeWallet();
  await making;
  const handle = await until("the new wallet opens", async () => {
    const id = await open();
    return Number(id) > 0 ? `int32:${id}` : null;
  });
  const folder = `string:${OLD_APP} Keys`;
  await wallet("createFolder", handle, folder, `string:${OLD_APP}`);
  const wrote = await wallet("writePassword", handle, folder, `string:${OLD_APP} Safe Storage`, `string:${password}`, `string:${OLD_APP}`);
  expect("the wallet holds the older version's key", wrote === "0", wrote);
  await wallet("close", handle, "boolean:true", `string:${OLD_APP}`);

  await startKeyring(false);
  startApp();
  await unlock("locked");
  await appOpens("brought-over");
  await quitApp();
  const first = await kept();
  const relay = (json: string): unknown => (JSON.parse(json) as Record<string, unknown>)["relayUrl"];
  expect("the older store comes over, sealed under a key of its own", relay(first.json) === old.relayUrl && !first.key.includes(password), first.json);
  expect("the older file stays as it was", readFileSync(file).equals(sealed));

  writeFileSync(file, "a later start must not read this");
  startApp();
  await appOpens("next-start");
  await quitApp();
  expect("the next start brings nothing over again", same(first, await kept()));
}

mkdirSync(OUT);
mkdirSync(HOME);
mkdirSync("/tmp/run", { mode: 0o700 });
try {
  start(["Xvfb", ":9", "-screen", "0", "1400x900x24"]);
  await until("the screen starts", () => (existsSync("/tmp/.X11-unix/X9") ? true : null));
  start(["openbox"]);
  await run(["dbus-update-activation-environment", ...Object.keys(env).filter((name) => name !== "DBUS_SESSION_BUS_ADDRESS")]);
  if (part === "kwallet-older") await older();
  else await cancelled();
} catch (e) {
  await picture("failed");
  console.log(`FAIL  ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  const log = join(DATA, "logs", "main.log");
  if (existsSync(log)) writeFileSync(join(OUT, "main.log"), readFileSync(log));
}
process.exit();

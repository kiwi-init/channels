interface Target {
  type: string;
  webSocketDebuggerUrl: string;
}

const [port = "", expression = ""] = process.argv.slice(2);
const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Target[];
const page = targets.find((t) => t.type === "page");
if (!page) throw new Error("the app's window has no page to ask");
const socket = new WebSocket(page.webSocketDebuggerUrl);
const answer = await new Promise<string>((done, fail) => {
  setTimeout(() => fail(new Error("the page didn't answer within 10 s")), 10_000);
  socket.onerror = () => fail(new Error("the page's debugger refused the connection"));
  socket.onmessage = (e) => done(String(e.data));
  socket.onopen = () => socket.send(JSON.stringify(expression === "reload" ? { id: 1, method: "Page.reload" } : { id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
});
socket.close();
const { result } = JSON.parse(answer) as { result?: { result?: { value?: unknown } } };
console.log(String(result?.result?.value ?? ""));
process.exit(0);

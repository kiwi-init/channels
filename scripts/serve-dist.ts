import { resolve, sep } from "node:path";

/** Serves a built UI folder on a free local port, the way the app's own server does: a path without a file extension is the app. */
export const serveDist = (dist: string) => {
  const root = resolve(dist);
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      let path: string;
      try {
        path = decodeURIComponent(new URL(req.url).pathname);
      } catch {
        // A malformed escape: no file has that name.
        return new Response("not found", { status: 404 });
      }
      const at = resolve(root, `.${path === "/" || !path.includes(".") ? "/index.html" : path}`);
      if (!at.startsWith(root + sep)) return new Response("not found", { status: 404 });
      const file = Bun.file(at);
      return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
    },
  });
};

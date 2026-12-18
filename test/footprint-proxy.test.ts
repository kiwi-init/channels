import { expect, test } from "bun:test";

import { proxiedHost } from "../scripts/footprint.ts";

test("the footprint's proxy names the host a tunnel or a plain request asks for", () => {
  expect(proxiedHost("CONNECT redirector.gvt1.com:443 HTTP/1.1\r\nHost: redirector.gvt1.com:443\r\n\r\n")).toBe("redirector.gvt1.com");
  expect(proxiedHost("CONNECT [2001:db8::1]:443 HTTP/1.1\r\n\r\n")).toBe("[2001:db8::1]");
  expect(proxiedHost("GET http://Example.COM:8080/a?b HTTP/1.1\r\n\r\n")).toBe("example.com");
  expect(proxiedHost("GET /local HTTP/1.1\r\n\r\n")).toBeNull();
  expect(proxiedHost("")).toBeNull();
});

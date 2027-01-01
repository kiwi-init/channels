import { expect, test } from "bun:test";

import { fileDrag } from "./dropped";

test("a drag of files is taken, a drag of a link or of text is left to the box", () => {
  expect(fileDrag({ types: ["text/uri-list", "Files"] })).toBe(true);
  expect(fileDrag({ types: ["text/uri-list", "text/html"] })).toBe(false);
  expect(fileDrag({ types: ["text/plain"] })).toBe(false);
});

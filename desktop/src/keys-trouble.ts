import { errorText } from "./main-log.ts";

const SECRET = /[A-Za-z0-9_+=-]{20,}/g;
const SECRET_OR_PATH = /[A-Za-z0-9_+/=-]{20,}/g;

export const troubleText = (why: unknown): string =>
  errorText(why)
    .split("\n")
    .map((line) => line.replace(/^\s+at /.test(line) ? SECRET : SECRET_OR_PATH, "…"))
    .join("\n");

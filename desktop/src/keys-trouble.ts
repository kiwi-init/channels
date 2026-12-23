import { errorText } from "./main-log.ts";

const SECRET = /[A-Za-z0-9_+=-]{20,}/g;

export const troubleText = (why: unknown): string => errorText(why).replace(SECRET, "…");

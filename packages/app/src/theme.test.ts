import { afterEach, expect, test } from "bun:test";

import { applyStoredAppearance, nextTextSize, parseTextFont, setAppearance, setTextFont, setTextSize, setTint } from "./theme";

test("the zoom keys step through Settings' text sizes, stop at either end, and ⌘0 goes back to Default", () => {
  expect(nextTextSize("default", "bigger")).toBe("large");
  expect(nextTextSize("large", "bigger")).toBe("larger");
  expect(nextTextSize("larger", "bigger")).toBe("largest");
  expect(nextTextSize("largest", "bigger")).toBe("largest");
  expect(nextTextSize("default", "smaller")).toBe("small");
  expect(nextTextSize("small", "smaller")).toBe("small");
  expect(nextTextSize("small", "bigger")).toBe("default");
  expect(nextTextSize("largest", "reset")).toBe("default");
});

test("a stored font reads back as one Settings offers, and anything else is the system font", () => {
  expect(parseTextFont("inter")).toBe("inter");
  expect(parseTextFont("lato")).toBe("lato");
  expect(parseTextFont("atkinson")).toBe("atkinson");
  expect(parseTextFont(null)).toBe("system");
  expect(parseTextFont("Comic Sans")).toBe("system");
});

const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function fakeRoot() {
  const dataset: Record<string, string> = {};
  const styles = new Map<string, string>();
  const document = {
    documentElement: {
      dataset,
      style: {
        setProperty: (key: string, value: string) => styles.set(key, value),
        removeProperty: (key: string) => styles.delete(key),
      },
    },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  return { dataset, styles };
}

function restoreGlobals() {
  if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
  else Reflect.deleteProperty(globalThis, "document");
  if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
}

afterEach(restoreGlobals);

test("private or sandboxed storage doesn't break boot or the appearance setters", () => {
  const { dataset, styles } = fakeRoot();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError");
    },
  });
  expect(() => applyStoredAppearance()).not.toThrow();
  expect(() => setAppearance("dark")).not.toThrow();
  expect(dataset.theme).toBe("dark");
  expect(() => setTextSize("large")).not.toThrow();
  expect(styles.get("--text-scale")).toBe("1.25");
  expect(() => setTextFont("inter")).not.toThrow();
  expect(dataset.font).toBe("inter");
  expect(() => setTint("#123456")).not.toThrow();
  expect(dataset.tint).toBe("");
  expect(styles.get("--tint")).toBe("#123456");
});

test("a full storage still applies the look for this load", () => {
  const { dataset, styles } = fakeRoot();
  const storage = {
    getItem: () => null,
    key: () => null,
    get length(): number {
      return 0;
    },
    setItem: () => {
      throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
    },
    removeItem: () => {
      throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
    },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  expect(() => setAppearance("light")).not.toThrow();
  expect(dataset.theme).toBe("light");
  expect(() => setTextSize("larger")).not.toThrow();
  expect(styles.get("--text-scale")).toBe("1.4");
  expect(() => setTint("#abcdef")).not.toThrow();
  expect(dataset.tint).toBe("");
  expect(styles.get("--tint")).toBe("#abcdef");
});

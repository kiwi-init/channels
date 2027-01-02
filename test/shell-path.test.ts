// The PATH line `kiwi setup` and the desktop app add: the same profile and line as the install script,
// written once, and never when the profile already names the folder.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureOnPath, inTempFolder, profileFor } from "@kiwi/core/node/shell-path.ts";
import { found, ODD_NAMES, SHELLS } from "./shell-finds.ts";

const MARK = "# Added by a test.";

function inHome(fn: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "kiwi-path-"));
  try {
    fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("profileFor", () => {
  const home = "/home/ana";
  const at = (SHELL: string | undefined, platform: NodeJS.Platform = "linux", extra: Record<string, string> = {}) => profileFor({ mark: MARK, home, platform, env: { SHELL, ...extra } });

  test("each shell's own profile", () => {
    expect(at("/bin/zsh").file).toBe("/home/ana/.zshrc");
    expect(at("/bin/zsh", "linux", { ZDOTDIR: "/home/ana/.config/zsh" }).file).toBe("/home/ana/.config/zsh/.zshrc");
    expect(at("/bin/bash").file).toBe("/home/ana/.bashrc");
    expect(at("/bin/bash", "darwin").file).toBe("/home/ana/.bash_profile");
    expect(at("/usr/bin/fish").file).toBe("/home/ana/.config/fish/conf.d/kiwi.fish");
    expect(at("/usr/bin/fish", "linux", { XDG_CONFIG_HOME: "/home/ana/xdg" }).file).toBe("/home/ana/xdg/fish/conf.d/kiwi.fish");
    for (const unusable of ["", "relative"]) expect(at("/usr/bin/fish", "linux", { XDG_CONFIG_HOME: unusable }).file).toBe("/home/ana/.config/fish/conf.d/kiwi.fish");
    expect(at("/bin/ksh").file).toBe("/home/ana/.profile");
    expect(at(undefined, "darwin").file).toBe("/home/ana/.zshrc");
  });

  test("the line names the folder under $HOME, or as given when it's elsewhere", () => {
    expect(at("/bin/zsh").line).toBe('export PATH="$HOME/.kiwi/bin:$PATH"');
    expect(at("/usr/bin/fish").line).toBe('fish_add_path -g "$HOME/.kiwi/bin"');
    expect(at("/bin/zsh", "linux", { KIWI_INSTALL: "/opt/kiwi/bin" }).line).toBe('export PATH="/opt/kiwi/bin:$PATH"');
  });
});

describe("ensureOnPath", () => {
  for (const shell of SHELLS)
    test.skipIf(process.platform === "win32" || !Bun.which(shell))(`${shell} finds kiwi in a folder with special characters, and the line comes once`, () =>
      inHome((root) => {
        const home = join(root, "home");
        for (const name of ODD_NAMES)
          for (const at of [home, join(root, "elsewhere")]) {
            rmSync(home, { recursive: true, force: true });
            const dir = join(at, name, "bin");
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "kiwi"), "#!/bin/sh\n", { mode: 0o755 });
            const o = { mark: MARK, home, dir, env: { SHELL: shell } };
            const file = ensureOnPath(o);
            expect(file).not.toBeNull();
            expect(found(shell, file ?? "", home)).toBe(join(dir, "kiwi"));
            expect(ensureOnPath(o)).toBeNull();
          }
      }),
    );

  test("adds the marked line once, after a profile with no trailing newline", () =>
    inHome((home) => {
      const rc = join(home, ".zshrc");
      writeFileSync(rc, "setopt autocd");
      const o = { mark: MARK, home, platform: "linux" as const, env: { SHELL: "/bin/zsh" } };
      expect(ensureOnPath(o)).toBe(rc);
      expect(ensureOnPath(o)).toBeNull();
      expect(readFileSync(rc, "utf8")).toBe(`setopt autocd\n\n${MARK}\nexport PATH="$HOME/.kiwi/bin:$PATH"\n`);
    }));

  test("a profile naming the folder any common way is left alone", () =>
    inHome((home) => {
      const rc = join(home, ".bashrc");
      for (const spelled of [`${home}/.kiwi/bin`, "$HOME/.kiwi/bin", "${HOME}/.kiwi/bin", "~/.kiwi/bin"]) {
        writeFileSync(rc, `export PATH=${spelled}:$PATH\n`);
        expect(ensureOnPath({ mark: MARK, home, platform: "linux", env: { SHELL: "/bin/bash" } })).toBeNull();
      }
    }));

  test("a profile outside a temp folder never gets a line into one: it would outlive the folder and shadow kiwi", () =>
    inHome((home) =>
      inHome((temp) => {
        const rc = join(home, ".zshrc");
        writeFileSync(rc, "setopt autocd\n");
        const o = { mark: MARK, home, platform: "darwin" as const, env: { SHELL: "/bin/zsh" }, temps: [temp] };
        expect(ensureOnPath({ ...o, dir: join(temp, "cold-1", "bin") })).toBeNull();
        expect(readFileSync(rc, "utf8")).toBe("setopt autocd\n");
        expect(ensureOnPath({ ...o, dir: join(home, ".kiwi", "bin") })).toBe(rc);
        expect(ensureOnPath({ ...o, temps: [temp, home], dir: join(temp, "cold-1", "bin") })).toBe(rc);
      }),
    ));

  test("temp folders are told apart through their links, and a folder not made yet by its parent", () =>
    inHome((temp) => {
      expect(inTempFolder(tmpdir())).toBe(true);
      expect(inTempFolder("/tmp/x/bin")).toBe(true);
      expect(inTempFolder(join(temp, "not-made-yet", "bin"), [temp])).toBe(true);
      expect(inTempFolder(join(temp, "..", "elsewhere"), [temp])).toBe(false);
      expect(inTempFolder(`${temp}-sibling`, [temp])).toBe(false);
    }));

  test("Windows keeps PATH in the registry: nothing is written", () =>
    inHome((home) => {
      expect(ensureOnPath({ mark: MARK, home, platform: "win32", env: { SHELL: "/bin/zsh" } })).toBeNull();
    }));
});

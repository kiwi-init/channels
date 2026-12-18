export type LinuxArch = "x64" | "arm64";

export const EXECUTABLE = "channels-desktop";

export const EL_EXECUTABLE = "channels";

export const BREEZE_DARK_APPS: ReadonlyArray<{ size: number; dir: string }> = [
  { size: 16, dir: "16" },
  { size: 22, dir: "22" },
  { size: 32, dir: "32" },
  { size: 256, dir: "48" },
];

export const pngInSvg = (png: Uint8Array, size: number): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
  `<image width="${size}" height="${size}" xlink:href="data:image/png;base64,${Buffer.from(png).toString("base64")}"/></svg>\n`;
export const APP_FOLDER = "Channels";
export const ELECTROBUN_LAUNCHER = "electrobun-launcher";
export const MAX_DOWNLOAD = 60 * 1024 ** 2;
export const LEFT_OUT = ["bin/bspatch", "bin/zig-zstd", "Resources/uninstall", `${APP_FOLDER}.desktop`] as const;

export const RUNTIME_RELEASE = "20251108";
export const RUNTIME_SHA256: Record<LinuxArch, string> = {
  x64: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
  arm64: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
};

export const appImageArch = (arch: LinuxArch): string => (arch === "x64" ? "x86_64" : "aarch64");
export const appImageName = (version: string, arch: LinuxArch): string => `Channels-${version}-linux-${appImageArch(arch)}.AppImage`;
export const runtimeUrl = (arch: LinuxArch): string => `https://github.com/AppImage/type2-runtime/releases/download/${RUNTIME_RELEASE}/runtime-${appImageArch(arch)}`;

export function archOfArtifact(name: string): LinuxArch | null {
  const m = new RegExp(`^stable-linux-(x64|arm64)-${APP_FOLDER}\\.tar\\.zst$`).exec(name);
  return m ? (m[1] as LinuxArch) : null;
}

export function desktopEntry(exec: string, version?: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Channels",
    "Comment=Agents and people working together in end-to-end encrypted channels",
    `Exec=${exec} %U`,
    `Icon=${EXECUTABLE}`,
    "Terminal=false",
    `StartupWMClass=${APP_FOLDER}`,
    "StartupNotify=true",
    "Categories=Utility;",
    "MimeType=x-scheme-handler/kiwi;",
    ...(version ? [`X-AppImage-Version=${version}`] : []),
    "",
  ].join("\n");
}

export const APP_RUN = ["#!/bin/sh", 'HERE="$(dirname "$(readlink -f "$0")")"', `exec "$HERE/${APP_FOLDER}/bin/launcher" "$@"`, ""].join("\n");

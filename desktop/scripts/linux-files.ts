export type LinuxArch = "x64" | "arm64";

export const EXECUTABLE = "channels-desktop";

export const EL_EXECUTABLE = "channels";

export const BREEZE_DARK_APPS: ReadonlyArray<{ size: number; dir: string }> = [
  { size: 16, dir: "16" },
  { size: 22, dir: "22" },
  { size: 32, dir: "32" },
  { size: 256, dir: "48" },
];

export const darkIcon = (dir: string): string => `icons-dark/${dir}.svg`;

export const pngInSvg = (png: Uint8Array, size: number): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
  `<image width="${size}" height="${size}" xlink:href="data:image/png;base64,${Buffer.from(png).toString("base64")}"/></svg>\n`;

const APP_FOLDER = "Channels";

const appImageArch = (arch: LinuxArch): string => (arch === "x64" ? "x86_64" : "aarch64");
export const appImageName = (version: string, arch: LinuxArch): string => `Channels-${version}-linux-${appImageArch(arch)}.AppImage`;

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

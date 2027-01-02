import path from "node:path";

import { iconFile, iconImages, setExeIcon } from "./eb-icon.ts";

const [dir = "", kind = "", file = ""] = process.argv.slice(2);
const images = iconImages(path.resolve(dir));
if (kind === "exe") await setExeIcon(file, images);
else await Bun.write(file, iconFile(images));

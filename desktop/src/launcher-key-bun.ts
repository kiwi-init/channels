import { bunLibsecret, bunUnsetenv } from "./ffi-bun.ts";
import { keySourcesWith, type KeySources } from "./launcher-key.ts";
import type { KeyDeps } from "./secrets.ts";

const bunKeys: KeyDeps = { secrets: Bun.secrets, libsecret: bunLibsecret, unsetenv: bunUnsetenv };

export const keySources = (platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): KeySources => keySourcesWith(bunKeys, platform, env);

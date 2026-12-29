import { expect, test } from "bun:test"
import { modelWords } from "~/model-words"

test("a model id reads as the model's name", () => {
  const said = {
    "claude-opus-5-6": "Opus 5.6",
    "claude-opus-5-6[1m]": "Opus 5.6",
    "claude-haiku-5-5-20261001": "Haiku 5.5",
    "anthropic/claude-opus-5-5": "Opus 5.5",
    opus: "Opus",
    claude: "Claude",
    "gpt-6.3-astra": "GPT-6.3 Astra",
    "gpt-5-codex": "GPT-5 Codex",
    "openai/gpt-oss-120b:free": "GPT OSS 120b",
    "o3-mini": "o3 Mini",
    "gemini-3.1-pro": "Gemini 3.1 Pro",
    "kimi-k3": "Kimi K3",
    "glm-5": "GLM 5",
    "Gemini 4 Neon": "Gemini 4 Neon",
  }
  expect(Object.fromEntries(Object.keys(said).map((id) => [id, modelWords(id)]))).toEqual(said)
})

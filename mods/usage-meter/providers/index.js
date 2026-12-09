import { fetchAntigravityProvider } from "./antigravity.js";
import { fetchClaudeProvider } from "./claude.js";
import { fetchCodexProvider } from "./codex.js";
import { fetchDevinProvider } from "./devin.js";
import { fetchGeminiProvider } from "./gemini.js";
import { fetchKiroProvider } from "./kiro.js";
import { fetchGrokProvider } from "./grok.js";
import { loadCustomProviderSpecs, fetchCustomProvider } from "./custom.js";

export const BUILTIN_PROVIDER_DEFS = [
  {
    id: "antigravity",
    title: "Antigravity",
    order: 10,
    liveMatch: "antigravity",
    staleOpenMs: 45_000,
    fetch: (opts) => fetchAntigravityProvider(opts),
  },
  {
    id: "claude",
    title: "Claude Code",
    order: 30,
    liveMatch: "claude",
    staleOpenMs: 30_000,
    fetch: (opts) => fetchClaudeProvider(opts),
  },
  {
    id: "devin",
    title: "Devin",
    order: 35,
    liveMatch: "devin",
    staleOpenMs: 30_000,
    fetch: (opts) => fetchDevinProvider(opts),
  },
  {
    id: "codex",
    title: "OpenAI Codex",
    order: 40,
    liveMatch: "codex",
    staleOpenMs: 30_000,
    fetch: (opts) => fetchCodexProvider(opts),
  },
  {
    id: "gemini",
    title: "Gemini CLI",
    order: 50,
    liveMatch: "gemini",
    staleOpenMs: 45_000,
    fetch: (opts) => fetchGeminiProvider(opts),
  },
  {
    id: "kiro",
    title: "Kiro",
    order: 55,
    liveMatch: "kiro",
    staleOpenMs: 20_000,
    fetch: (opts) => fetchKiroProvider(opts),
  },
  {
    id: "grok",
    title: "SuperGrok",
    order: 60,
    liveMatch: "grok",
    staleOpenMs: 20_000,
    fetch: (opts) => fetchGrokProvider(opts),
  },
];

export { loadCustomProviderSpecs, fetchCustomProvider };

const DEFAULT_MAX_AGE_MS = 5 * 60_000;

const number = (value) => {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;

function timestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function freshChat(reading, now, maxAgeMs) {
  const at = timestamp(reading?.updatedAt);
  return at != null && now - at <= maxAgeMs;
}

/** The shared chat store wins by terminal address, then fresh chat ID, then local TUI read. */
export function contextFor({ shared = {}, tui = {}, address, chatId, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const sharedStore = object(shared) ?? {};
  const tuiStore = object(tui) ?? {};
  const byAddress = object(sharedStore[address]);
  if (byAddress && freshChat(byAddress, now, maxAgeMs) && contextPercent(byAddress) != null) return byAddress;

  const byChat = chatId ? object(sharedStore[`chat:${chatId}`]) : null;
  if (byChat && freshChat(byChat, now, maxAgeMs) && contextPercent(byChat) != null) return byChat;

  const local = object(tuiStore[address]);
  return contextPercent(local) != null ? local : null;
}

/** Return the unrounded, clamped context percentage, deriving it from token counts when needed. */
export function contextPercent(reading) {
  const pct = number(reading?.pct);
  const used = number(reading?.used);
  const window = number(reading?.window);
  const raw = pct ?? (used != null && window > 0 ? used / window * 100 : null);
  return raw == null ? null : Math.max(0, Math.min(100, raw));
}

export function contextLevel(reading) {
  const pct = contextPercent(reading);
  if (pct == null) return null;
  return pct >= 80 ? "high" : pct >= 50 ? "warn" : "normal";
}

export function formatTokens(value) {
  const n = number(value);
  if (n == null || n < 0) return null;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

/** Ready-to-render label and tooltip; absent fields simply leave out their clauses. */
export function contextPresentation(reading) {
  const percent = contextPercent(reading);
  const level = contextLevel(reading);
  const used = number(reading?.used);
  const window = number(reading?.window);
  const rounded = percent == null ? null : Math.round(percent);
  const tokens = used != null
    ? `${formatTokens(used)}${window != null ? ` / ${formatTokens(window)}` : ""} tokens`
    : window != null ? `${formatTokens(window)} token window` : null;
  const tooltip = [
    rounded == null ? null : `Context ${rounded}% used`,
    tokens,
    rounded == null ? null : `${100 - rounded}% left`,
  ].filter(Boolean).join(" · ");
  return { percent, level, tooltip };
}

const PROVIDER = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  antigravity: "antigravity",
  agy: "antigravity",
};

/** Match context-tui.mjs's provider list and field precedence. */
export function supportedProviderForTerminal(terminal) {
  for (const value of [terminal?.agent, terminal?.status?.app, terminal?.app, terminal?.program?.key]) {
    const provider = typeof value === "string" ? PROVIDER[value.toLowerCase()] : null;
    if (provider) return provider;
  }
  return null;
}

/** Live, local terminals for which context-tui.mjs has a reader. */
export function contextTerminals(terminals = []) {
  const seen = new Set();
  return terminals.filter((terminal) => {
    const address = terminal?.address;
    if (terminal?.state !== "live" || typeof address !== "string" || !address || address.includes("/") || !supportedProviderForTerminal(terminal) || seen.has(address)) return false;
    seen.add(address);
    return true;
  });
}

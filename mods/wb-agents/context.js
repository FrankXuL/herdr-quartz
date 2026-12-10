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

function hasContextOrTelemetry(reading) {
  return contextPercent(reading) != null
    || number(reading?.rate) != null
    || number(reading?.ttftMs) != null
    || number(reading?.cacheHitPct) != null
    || number(reading?.outputTokens) != null
    || reading?.streaming === true;
}

function withLocalContext(reading, local) {
  if (contextPercent(reading) != null || contextPercent(local) == null) return reading;
  return {
    ...local,
    ...reading,
    pct: local?.pct ?? reading?.pct,
    used: local?.used ?? reading?.used,
    window: local?.window ?? reading?.window,
  };
}

/** The shared chat store wins by terminal address, then fresh chat ID, then local TUI read. */
export function contextFor({ shared = {}, tui = {}, address, chatId, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const sharedStore = object(shared) ?? {};
  const tuiStore = object(tui) ?? {};
  const local = object(tuiStore[address]);
  const byAddress = object(sharedStore[address]);
  if (byAddress && freshChat(byAddress, now, maxAgeMs) && hasContextOrTelemetry(byAddress)) return withLocalContext(byAddress, local);

  const byChat = chatId ? object(sharedStore[`chat:${chatId}`]) : null;
  if (byChat && freshChat(byChat, now, maxAgeMs) && hasContextOrTelemetry(byChat)) return withLocalContext(byChat, local);

  return hasContextOrTelemetry(local) ? local : null;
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
  const rate = number(reading?.rate);
  const ttftMs = number(reading?.ttftMs);
  const cacheHitPct = number(reading?.cacheHitPct);
  const outputTokens = number(reading?.outputTokens);
  const tokens = used != null
    ? `${formatTokens(used)}${window != null ? ` / ${formatTokens(window)}` : ""} tokens`
    : window != null ? `${formatTokens(window)} token window` : null;
  const rateLabel = rate == null ? null : `${reading?.rateEstimated === true ? "~" : ""}${Math.round(rate)} tok/s`;
  const ttft = ttftMs == null || ttftMs < 0 ? null : `TTFT ${Math.round(ttftMs)} ms`;
  const tooltip = [
    rounded == null ? null : `Context ${rounded}% used`,
    tokens,
    rounded == null ? null : `${100 - rounded}% left`,
    rateLabel,
    ttft,
    cacheHitPct == null ? null : `Cache ${Math.round(cacheHitPct)}%`,
    outputTokens == null ? null : `Output ${formatTokens(outputTokens)} tokens`,
    reading?.streaming === true ? "Streaming" : null,
    percent != null && percent >= 85 ? "High context (85%+): use /compact to free space" : null,
  ].filter(Boolean).join(" · ");
  return { percent, level, tooltip };
}

const BUILTIN_PROVIDER = new Map([
  ["claude", "claude"],
  ["claude-code", "claude"],
  ["codex", "codex"],
  ["antigravity", "antigravity"],
  ["agy", "antigravity"],
  ["pi", "pi"],
  ["pi-coding-agent", "pi"],
  ["myflicker", "myflicker"],
]);

function executable(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const path = value.trim().replace(/\\/g, "/").toLowerCase();
  const at = path.lastIndexOf("/");
  const basename = path.slice(at + 1).replace(/\.(?:exe|cmd|bat)$/i, "");
  return { path, basename, hasPath: at >= 0 };
}

function firstCommandToken(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const match = /^(?:"([^\"]+)"|'([^']+)'|(\S+))/.exec(value.trim());
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function executableMatches(candidate, configured) {
  if (!candidate || !configured) return false;
  if (candidate.path === configured.path) return true;
  return (!candidate.hasPath || !configured.hasPath) && candidate.basename === configured.basename;
}

function commandLineStartsWith(value, configured) {
  if (typeof value !== "string" || !configured) return false;
  const line = value.trim().replace(/\\/g, "/").toLowerCase();
  const path = configured.path;
  for (const prefix of [path, `"${path}"`, `'${path}'`]) {
    if (line.startsWith(prefix) && (line.length === prefix.length || /\s/.test(line[prefix.length]))) return true;
  }
  return false;
}

function registeredProviderForExecutable(candidate, providers) {
  const builtin = candidate?.basename ? BUILTIN_PROVIDER.get(candidate.basename) : null;
  if (builtin) return builtin;
  const record = providers.find((provider) =>
    [provider?.command, provider?.resolvedCommand].some((value) => executableMatches(candidate, executable(value))));
  return typeof record?.id === "string" && record.id.trim() ? record.id.trim() : null;
}

function registeredProviderForCommandLine(value, providers) {
  const record = providers.find((provider) =>
    [provider?.command, provider?.resolvedCommand].some((configured) => commandLineStartsWith(value, executable(configured))));
  if (typeof record?.id === "string" && record.id.trim()) return record.id.trim();
  return registeredProviderForExecutable(executable(firstCommandToken(value)), providers);
}

function providerFromName(value, providers) {
  if (typeof value !== "string" || !value.trim()) return null;
  const name = value.trim().toLowerCase();
  const builtin = BUILTIN_PROVIDER.get(name);
  if (builtin) return builtin;
  const byId = providers.find((provider) =>
    [provider?.id, provider?.herdrApp].some((candidate) => typeof candidate === "string" && candidate.trim().toLowerCase() === name));
  if (typeof byId?.id === "string" && byId.id.trim()) return byId.id.trim();
  const candidate = executable(value);
  return registeredProviderForExecutable(candidate, providers);
}

function providerFromCommand(terminal, providers) {
  const program = terminal?.program;
  const values = [
    { value: typeof program === "string" ? program : null, kind: "commandLine" },
    { value: program?.command, kind: "commandLine" },
    { value: program?.path, kind: "executable" },
    { value: program?.executable, kind: "executable" },
    { value: program?.name, kind: "executable" },
    { value: terminal?.foreground?.command, kind: "commandLine" },
    { value: terminal?.command, kind: "commandLine" },
    { value: terminal?.foreground?.argv?.[0], kind: "executable" },
    { value: terminal?.argv?.[0], kind: "executable" },
  ];
  for (const { value, kind } of values) {
    const provider = kind === "executable"
      ? registeredProviderForExecutable(executable(value), providers)
      : registeredProviderForCommandLine(value, providers);
    if (provider) return provider;
  }
  return null;
}

/** Match builtin providers or a record from Herdr's shared Registry cache. */
export function supportedProviderForTerminal(terminal, providerRecords = []) {
  const providers = Array.isArray(providerRecords) ? providerRecords : [];
  for (const value of [terminal?.agent, terminal?.status?.app, terminal?.app, terminal?.provider, terminal?.program?.key]) {
    const provider = providerFromName(value, providers);
    if (provider) return provider;
  }
  return providerFromCommand(terminal, providers);
}

/** Live, local terminals for which context-tui.mjs has a reader. */
export function contextTerminals(terminals = [], providerRecords = []) {
  const seen = new Set();
  return terminals.filter((terminal) => {
    const address = terminal?.address;
    if (terminal?.state !== "live" || typeof address !== "string" || !address || address.includes("/") || !supportedProviderForTerminal(terminal, providerRecords) || seen.has(address)) return false;
    seen.add(address);
    return true;
  });
}

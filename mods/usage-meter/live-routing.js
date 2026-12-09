import { div, svg, image, PathBuilder, Background } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import * as fs from "fs/promises";
import net from "net";
import { Buffer } from "buffer";
import path from "path";
import * as herdr from "herdr";

export const PILL_LINGER_MS = 2_500;
export const STAGE_LINGER_MS = 6_000;
export const LIVE_QUIET_MS = 15_000;
export const QUOTA_SYNC_DELAY_MS = 400;
export const CAROUSEL_PERIOD_MS = 2_400;
export const AGY_STALE_TTL_MS = 90_000;
export const AGY_DIRECT_COLOR = "#2e9fc9";

const LIVE_TPS_WINDOW_MS = 2_800;
const LIVE_TPS_MIN_SPAN_MS = 450;
const LIVE_TPS_MIN_DELTA_TOK = 8;
const LIVE_TPS_STALE_MS = 4_000;
const MAX_PLAUSIBLE_TPS = 2_500;
const RECENT_SPEED_TTL_MS = 10 * 60 * 1000;
const AGY_SPEED_FETCH_COOLDOWN_MS = 2_500;
const AGY_SPEED_DEBOUNCE_MS = 650;

const MAX_ROUTES = 32;
const MAX_STAGE_LANES = 4;
const MAX_PILL_ICONS = 3;
const IDLE_PILL_WIDTH = 68;

const isChecking = () => typeof herdr.checking === "function" && herdr.checking();

function resolveAppHome() {
  if (typeof herdr.appHome === "function" && herdr.appHome()) {
    return herdr.appHome();
  }
  return `${herdr.home()}/.config/herdr-app`;
}

// Pre-built unit rectangle path (percentage coordinates stretch to parent box).
const FULL_RECT = PathBuilder.fill()
  .move_to(0, 0)
  .line_to("100%", 0)
  .line_to("100%", "100%")
  .line_to(0, "100%")
  .close()
  .build();

// Canonical 12-color Agent palette (pure red is reserved strictly for upstream errors).
export const AGENT_PALETTE = [
  "#d97757", // 0: claude
  "#bd8638", // 1: commandcode
  "#a59234", // 2: opencode
  "#849e4a", // 3: goose
  "#5aa66c", // 4: pi
  "#25a98f", // 5: cursor / default active
  "#00a6b0", // 6: dsh
  "#2e9fc9", // 7: gemini / antigravity direct
  "#5e95d7", // 8: mimocode
  "#858ad7", // 9: codex
  "#a47fca", // 10: copilot / omo
  "#bb77b1", // 11: crush / omp
];

const AGENT_COLOR_MAP = {
  claude: "#d97757",
  "claude-code": "#d97757",
  "claude code": "#d97757",
  commandcode: "#bd8638",
  "command-code": "#bd8638",
  opencode: "#a59234",
  goose: "#849e4a",
  pi: "#5aa66c",
  pig: "#5aa66c",
  cursor: "#25a98f",
  "cursor-agent": "#25a98f",
  dsh: "#00a6b0",
  "dsh-tui": "#00a6b0",
  gemini: "#2e9fc9",
  "gemini-cli": "#2e9fc9",
  "gemini cli": "#2e9fc9",
  deveco: "#2e9fc9",
  antigravity: AGY_DIRECT_COLOR,
  "antigravity ide": AGY_DIRECT_COLOR,
  "agy ide": AGY_DIRECT_COLOR,
  "agy cli": AGY_DIRECT_COLOR,
  "agy-cli": AGY_DIRECT_COLOR,
  "agy-ide": AGY_DIRECT_COLOR,
  agy: AGY_DIRECT_COLOR,
  mimocode: "#5e95d7",
  codex: "#858ad7",
  "codex-cli": "#858ad7",
  "openai codex": "#858ad7",
  grok: "#5e95d7",
  copilot: "#a47fca",
  "github-copilot": "#a47fca",
  omo: "#a47fca",
  amp: "#d97757",
  kimi: "#5e95d7",
  kiro: "#a47fca",
  crush: "#bb77b1",
  omp: "#bb77b1",
  "oh-my-pi": "#bb77b1",
};

const AGENT_LABELS = {
  claude: "Claude",
  "claude-code": "Claude",
  "claude code": "Claude",
  codex: "Codex",
  "codex-cli": "Codex",
  gemini: "Gemini",
  "gemini-cli": "Gemini",
  grok: "Grok",
  pi: "Pi",
  pig: "PiG",
  opencode: "OpenCode",
  cursor: "Cursor",
  "cursor-agent": "Cursor",
  copilot: "Copilot",
  "github-copilot": "Copilot",
  dsh: "DSH",
  "dsh-tui": "DSH",
  antigravity: "Antigravity",
  "antigravity ide": "AGY IDE",
  "agy ide": "AGY IDE",
  "agy cli": "agy CLI",
  agy: "agy CLI",
  amp: "Amp",
  crush: "Crush",
  omp: "OMP",
  goose: "Goose",
  commandcode: "CmdCode",
  "command-code": "CmdCode",
  kimi: "Kimi",
  kiro: "Kiro",
};

const BACKGROUND_NOISE_KINDS = new Set([
  "connection_check",
  "thread_title",
  "prompt_suggestion",
  "compact",
]);

const FAIL_LABELS = {
  quota: "quota out",
  rate: "rate limit",
  overloaded: "overloaded",
  credit: "no credit",
  auth: "auth err",
  canceled: "canceled",
  overflow: "ctx full",
  room: "busy",
  slow: "slow",
  offline: "offline",
  proxy: "proxy err",
  other: "error",
};

const GENERIC_PROVIDER_TOKENS = new Set([
  "",
  "api",
  "agent",
  "gateway",
  "direct",
  "terminal",
  "program",
  "shell",
]);

/** Parses `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa` into `{ rgb6, alphaByte }` without dropping alpha. */
export function parseHexRgba(input) {
  if (typeof input !== "string" || !input.startsWith("#")) return null;
  const raw = input.slice(1).trim();
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return {
      rgb6: `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toLowerCase(),
      alphaByte: 255,
    };
  }
  if (/^[0-9a-fA-F]{4}$/.test(raw)) {
    return {
      rgb6: `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toLowerCase(),
      alphaByte: parseInt(`${raw[3]}${raw[3]}`, 16),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return {
      rgb6: `#${raw}`.toLowerCase(),
      alphaByte: 255,
    };
  }
  if (/^[0-9a-fA-F]{8}$/.test(raw)) {
    return {
      rgb6: `#${raw.slice(0, 6)}`.toLowerCase(),
      alphaByte: parseInt(raw.slice(6, 8), 16),
    };
  }
  return null;
}

/** Normalizes any hex literal to GPUI-compatible `#rrggbb` or `#rrggbbaa` while preserving existing alpha. */
export function validGpuiColor(input, fallback = "#888888") {
  const parsed = parseHexRgba(input);
  if (!parsed) return fallback;
  if (parsed.alphaByte >= 255) return parsed.rgb6;
  const aa = parsed.alphaByte.toString(16).padStart(2, "0");
  return `${parsed.rgb6}${aa}`;
}

/**
 * Applies `alpha` (0..1) to a hex color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) and returns `#rrggbbaa`.
 * Multiplies existing alpha (`(origAlpha / 255) * alpha`) so translucent tokens like `#ffffff14` never turn opaque.
 */
export function hexAlpha(input, alpha, fallback = "#888888") {
  const parsed =
    parseHexRgba(input) ?? parseHexRgba(fallback) ?? { rgb6: "#888888", alphaByte: 255 };
  const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  const finalAlpha = (parsed.alphaByte / 255) * clamped;
  const aa = Math.round(Math.max(0, Math.min(255, finalAlpha * 255)))
    .toString(16)
    .padStart(2, "0");
  return `${parsed.rgb6}${aa}`;
}

/** Concatenates TCP Uint8Array chunks before UTF-8 decoding so multi-byte codepoints never split. */
export function concatChunksUtf8(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) return "";
  if (typeof Buffer.concat === "function") {
    return Buffer.concat(chunks).toString("utf8");
  }
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const merged = Buffer.alloc(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged.toString("utf8");
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

export function canonicalAgentFamily(raw) {
  const k = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!k) return "";
  if (k === "agy" || k.startsWith("agy ") || k.startsWith("agy-") || k.startsWith("antigravity")) {
    return "antigravity";
  }
  if (k === "claude" || k === "claude-code" || k === "claude code" || k === "anthropic") {
    return "claude";
  }
  if (k === "codex" || k === "codex-cli" || k === "openai" || k === "openai codex") {
    return "codex";
  }
  if (k === "gemini" || k === "gemini-cli" || k === "gemini cli") {
    return "gemini";
  }
  if (k === "cursor" || k === "cursor-agent") return "cursor";
  if (k === "copilot" || k === "github-copilot") return "copilot";
  if (k === "commandcode" || k === "command-code") return "commandcode";
  if (k === "dsh" || k === "dsh-tui") return "dsh";
  if (k === "omp" || k === "oh-my-pi") return "omp";
  return k;
}

export function matchesLivePattern(candidate, pattern) {
  if (!candidate || !pattern) return false;
  if (Array.isArray(pattern)) {
    return pattern.some((p) => matchesLivePattern(candidate, p));
  }
  const norm = (s) =>
    String(s ?? "")
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-");
  const cand = norm(candidate);
  const pat = norm(pattern);
  if (!cand || !pat) return false;
  if (pat === "*") return true;
  if (pat.endsWith("*")) {
    const prefix = pat.slice(0, -1).replace(/-+$/, "");
    return Boolean(prefix) && (cand === prefix || cand.startsWith(prefix));
  }
  return cand === pat;
}

export function agentColor(agent) {
  const key = String(agent ?? "")
    .trim()
    .toLowerCase();
  if (!key) return AGENT_PALETTE[5];
  if (AGENT_COLOR_MAP[key]) return AGENT_COLOR_MAP[key];
  const fam = canonicalAgentFamily(key);
  if (AGENT_COLOR_MAP[fam]) return AGENT_COLOR_MAP[fam];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return AGENT_PALETTE[hash % AGENT_PALETTE.length];
}

export function formatAgentName(agent) {
  const raw = String(agent ?? "").trim();
  if (!raw) return "Agent";
  const lower = raw.toLowerCase();
  if (AGENT_LABELS[lower]) return AGENT_LABELS[lower];
  return raw.length > 10 ? `${raw.slice(0, 9)}…` : raw;
}

export function shortModelName(rawModel) {
  let s = String(rawModel ?? "").trim();
  if (!s) return "model";
  const slash = s.lastIndexOf("/");
  if (slash >= 0 && slash < s.length - 1) {
    s = s.slice(slash + 1);
  }
  s = s.replace(/-\d{8}$/, "");
  return s || "model";
}

function formatDirectDisplayName(rawModel, fallbackLabel = "Agent") {
  const s = String(rawModel ?? "").trim();
  if (!s || /^auto$/i.test(s)) return fallbackLabel;
  return shortModelName(s);
}

function normalizeCwd(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return s.replace(/\/+$/, "") || "/";
}

export function isAntigravityProgram(item) {
  return canonicalAgentFamily(item?.program?.key || item?.program?.id || item?.app) === "antigravity";
}

function extractWorkingAgentDescriptor(item) {
  if (!item || item.status !== "working") return null;
  const prog = item.program && typeof item.program === "object" ? item.program : null;
  const rawKey = String(prog?.key || item.app || "").trim().toLowerCase();
  const isAgent =
    Boolean(prog?.agent) ||
    Boolean(item.app) ||
    (Boolean(rawKey) && !prog?.shell && rawKey !== "shell" && rawKey !== "program");
  if (!isAgent) return null;

  const family = canonicalAgentFamily(rawKey || prog?.name || "agent") || "agent";
  const displayProgram =
    family === "antigravity"
      ? "Antigravity"
      : family === "claude"
        ? "Claude Code"
        : family === "codex"
          ? "Codex"
          : family === "gemini"
            ? "Gemini"
            : String(prog?.name || formatAgentName(family)).trim() || "Agent";
  const agentShort =
    family === "antigravity"
      ? "agy CLI"
      : String(prog?.name ? formatAgentName(rawKey || prog.name) : formatAgentName(family));

  const iconSpec =
    prog?.icon && typeof prog.icon === "string"
      ? {
          bucket: family,
          kind: prog.tint ? "svg" : "image",
          path: prog.icon,
        }
      : null;

  return {
    family,
    provider: family,
    agent: agentShort,
    displayModel: displayProgram,
    iconSpec,
  };
}

function formatCompactTok(n) {
  const val = Math.max(0, Math.round(Number(n) || 0));
  if (val >= 1_000) return `${(val / 1000).toFixed(1)}k`;
  return String(val);
}

function formatDurationSec(ms) {
  const v = Number(ms) || 0;
  if (v <= 0) return "";
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  const m = Math.floor(v / 60_000);
  const s = Math.round((v % 60_000) / 1000);
  return `${m}m${s}s`;
}

function tryOk(tr) {
  if (!tr) return false;
  const st = Number(tr.status) || 0;
  return (st === 0 || st < 400) && !tr.fail;
}

export function decodeTokPerSec(r) {
  const outTok =
    Number(r?.out) ||
    (Array.isArray(r?.usage) ? r.usage.reduce((acc, u) => acc + (Number(u?.out) || 0), 0) : 0) ||
    Number(r?.estTok) ||
    0;
  const ms = Number(r?.ms) || 0;
  const ttft = Number(r?.ttft) || Number(r?.ttft_ms) || 0;
  const flow = Number(r?.flow) || Number(r?.flow_ms) || 0;
  let genMs = 0;
  if (ttft > 0 && ms > ttft + 180) {
    genMs = ms - ttft;
  } else if (flow >= 220) {
    genMs = flow;
  } else if (ttft === 0 && ms >= 220) {
    genMs = ms;
  }
  if (outTok < 8 || genMs < 180) return 0;
  const rate = Math.round(outTok / (genMs / 1000));
  return rate >= 1 && rate <= MAX_PLAUSIBLE_TPS ? rate : 0;
}

export function updateRouteSpeedSamples(prev, next, now = Date.now()) {
  if (!next || typeof next !== "object") return;
  const prevTps = Number(prev?._liveTps) || 0;
  if (next.done) {
    next._tpsSamples = [];
    next._liveTps = prevTps;
    return;
  }

  const tok = Number(next.estTok) || 0;
  const sampleT = Number(next.contentAt) || now;
  const prevSamples = Array.isArray(prev?._tpsSamples) ? prev._tpsSamples : [];
  const lastPrev = prevSamples.length > 0 ? prevSamples[prevSamples.length - 1] : null;

  // Reset sampling buffer if a retry restarts output tokens at a smaller offset.
  let samples =
    lastPrev && tok > 0 && tok < lastPrev.tok ? [] : prevSamples.map((s) => ({ ...s }));
  let liveTps = lastPrev && tok > 0 && tok < lastPrev.tok ? 0 : prevTps;

  if (tok > 0) {
    const last = samples.length > 0 ? samples[samples.length - 1] : null;
    if (!last || tok > last.tok || sampleT > last.t + 150) {
      samples.push({ t: sampleT, tok });
    }
    while (samples.length > 1 && sampleT - samples[0].t > LIVE_TPS_WINDOW_MS) {
      samples.shift();
    }
    if (samples.length > 20) {
      samples.splice(0, samples.length - 20);
    }

    let anchor = null;
    for (let i = 0; i < samples.length; i += 1) {
      const cand = samples[i];
      if (sampleT - cand.t >= LIVE_TPS_MIN_SPAN_MS && tok - cand.tok >= LIVE_TPS_MIN_DELTA_TOK) {
        anchor = cand;
        break;
      }
    }
    if (anchor) {
      const spanSec = (sampleT - anchor.t) / 1000;
      const instant = (tok - anchor.tok) / spanSec;
      if (instant >= 1 && instant <= MAX_PLAUSIBLE_TPS) {
        liveTps = liveTps > 0 ? 0.45 * instant + 0.55 * liveTps : instant;
      }
    }
  }

  next._tpsSamples = samples;
  next._liveTps = liveTps;
}

export function computeStreamingTokPerSec(r, now = Date.now()) {
  const contentAt = Number(r?.contentAt) || 0;
  const samples = Array.isArray(r?._tpsSamples) ? r._tpsSamples : [];
  const lastSampleT = samples.length > 0 ? Number(samples[samples.length - 1]?.t) || 0 : 0;
  const refAt = contentAt > 0 ? contentAt : lastSampleT;
  if (refAt > 0 && now - refAt > LIVE_TPS_STALE_MS) {
    return 0;
  }

  const liveTps = Math.round(Number(r?._liveTps) || 0);
  if (liveTps >= 1 && liveTps <= MAX_PLAUSIBLE_TPS && refAt > 0) {
    return liveTps;
  }

  const estTok = Number(r?.estTok) || 0;
  if (estTok >= 15) {
    const startedMs = r?.time ? Date.parse(r.time) : NaN;
    const ttft = Number(r?.ttft) || 0;
    const flow = Number(r?.flow) || 0;
    const elapsedDecodeMs =
      contentAt > 0 && Number.isFinite(startedMs)
        ? Math.max(0, contentAt - (startedMs + ttft))
        : 0;
    const genMs = elapsedDecodeMs >= 300 ? elapsedDecodeMs : flow >= 300 ? flow : 0;
    if (genMs >= 300) {
      const rate = Math.round(estTok / (genMs / 1000));
      if (rate >= 1 && rate <= MAX_PLAUSIBLE_TPS) return rate;
    }
  }

  return 0;
}

function formatTpsCompact(tps, approx = false) {
  const n = Math.round(Number(tps) || 0);
  if (n <= 0) return "";
  return `${approx ? "~" : ""}${n}t/s`;
}

function resolveIconSpec(providerOrAgent, modelHint = "", explicitIcon = null) {
  if (explicitIcon && typeof explicitIcon === "object" && explicitIcon.path) {
    return {
      bucket: explicitIcon.bucket || String(providerOrAgent || "agent").toLowerCase(),
      kind: explicitIcon.kind === "image" ? "image" : "svg",
      path: explicitIcon.path,
    };
  }

  const p = String(providerOrAgent ?? "")
    .trim()
    .toLowerCase();
  const m = String(modelHint ?? "")
    .trim()
    .toLowerCase();

  // Explicit multi-color icons (`tint: false` in defaults/programs.json -> must use `image()`).
  if (
    p === "antigravity" ||
    p === "agy" ||
    p === "agy cli" ||
    p === "agy ide" ||
    p === "antigravity ide" ||
    p === "agy-cli" ||
    p === "agy-ide"
  ) {
    return { bucket: "antigravity", kind: "image", path: "icons/antigravity.svg" };
  }
  if (p === "claude" || p === "claude-code" || p === "claude code" || p === "anthropic") {
    return { bucket: "claude", kind: "image", path: "icons/claude.svg" };
  }
  if (p === "codex" || p === "codex-cli" || p === "openai" || p === "openai codex") {
    return { bucket: "codex", kind: "image", path: "icons/codex.svg" };
  }
  if (p === "kimi" || p === "moonshot") {
    return { bucket: "kimi", kind: "image", path: "icons/kimi.svg" };
  }
  if (p === "kiro") {
    return { bucket: "kiro", kind: "image", path: "icons/kiro.svg" };
  }
  if (p === "amp") return { bucket: "amp", kind: "image", path: "icons/amp.svg" };
  if (p === "crush") return { bucket: "crush", kind: "image", path: "icons/crush.svg" };
  if (p === "pig") return { bucket: "pig", kind: "image", path: "icons/pig.svg" };

  // Explicit monochrome icons (`tint: true` in defaults/programs.json -> use `svg().text_color()`).
  if (p === "grok" || p === "xai") {
    return { bucket: "grok", kind: "svg", path: "icons/grok.svg" };
  }
  if (p === "gemini" || p === "gemini-cli" || p === "gemini cli" || p === "google" || p === "vertex") {
    return { bucket: "gemini", kind: "svg", path: "icons/gemini.svg" };
  }
  if (p === "ollama" || p === "ollama-cloud") {
    return { bucket: "ollama", kind: "svg", path: "icons/ollama.svg" };
  }
  if (p === "opencode") return { bucket: "opencode", kind: "svg", path: "icons/opencode.svg" };
  if (p === "pi") return { bucket: "pi", kind: "svg", path: "icons/pi.svg" };
  if (p === "cursor" || p === "cursor-agent") {
    return { bucket: "cursor", kind: "svg", path: "icons/cursor.svg" };
  }
  if (p === "copilot" || p === "github-copilot") {
    return { bucket: "copilot", kind: "svg", path: "icons/copilot.svg" };
  }
  if (p === "dsh" || p === "dsh-tui") {
    return { bucket: "dsh", kind: "svg", path: "icons/dsh-tui.svg" };
  }
  if (p === "commandcode" || p === "command-code") {
    return { bucket: "commandcode", kind: "svg", path: "icons/command-code.svg" };
  }
  if (p === "goose") {
    return { bucket: "goose", kind: "svg", path: "icons/goose.svg" };
  }
  if (p === "omp" || p === "oh-my-pi") {
    return { bucket: "omp", kind: "svg", path: "icons/omp.svg" };
  }

  // Custom gateway/relay provider identifier -> generic relay glyph with distinct provider bucket.
  if (!GENERIC_PROVIDER_TOKENS.has(p)) {
    const headBucket = p.split(/[-_\s]+/)[0] || "relay";
    return {
      bucket: `relay:${headBucket}`,
      kind: "svg",
      path: "mods/usage-meter/providers/relay.svg",
    };
  }

  // Fallback to model family hints when provider is empty or generic.
  if (m.includes("claude")) return { bucket: "claude", kind: "image", path: "icons/claude.svg" };
  if (m.includes("gemini")) return { bucket: "gemini", kind: "svg", path: "icons/gemini.svg" };
  if (m.includes("grok")) return { bucket: "grok", kind: "svg", path: "icons/grok.svg" };
  if (m.includes("gpt") || m.includes("codex") || /\bo[134]\b/.test(m)) {
    return { bucket: "codex", kind: "image", path: "icons/codex.svg" };
  }
  if (m.includes("kimi")) return { bucket: "kimi", kind: "image", path: "icons/kimi.svg" };
  if (m.includes("deepseek") || m.includes("qwen") || m.includes("llama")) {
    return { bucket: "ollama", kind: "svg", path: "icons/ollama.svg" };
  }

  return { bucket: "agent", kind: "svg", path: "icons/agent.svg" };
}

export function renderBrandIcon(providerOrAgent, modelHint, size, tintHex, explicitIcon = null) {
  const spec = resolveIconSpec(providerOrAgent, modelHint, explicitIcon);
  if (spec.kind === "image") {
    return image(spec.path).size(size).flex_none();
  }
  return svg(spec.path).size(size).flex_none().text_color(validGpuiColor(tintHex, "#d6d8db"));
}

function findSeatForTry(r, tr) {
  const order = Array.isArray(r?.order) ? r.order : [];
  if (tr?.id) {
    const exact = order.find((s) => s && s.id === tr.id);
    if (exact) return exact;
  }
  return order[0] ?? null;
}

function trimLabel(raw, maxLen = 14) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function shortSeatWho(seat, fallbackProvider = "") {
  if (!seat) {
    return trimLabel(fallbackProvider) || "gateway";
  }
  if (seat.name && String(seat.name).trim()) {
    return trimLabel(seat.name, 15);
  }
  if (seat.plan) {
    if (/ultra/i.test(seat.plan)) return "AI Ultra";
    if (/starter/i.test(seat.plan)) return "Starter";
    if (/supergrok/i.test(seat.plan)) return "SuperGrok";
    if (/pro/i.test(seat.plan)) return "AI Pro";
  }
  if (seat.who) {
    const raw = String(seat.who).trim();
    const at = raw.indexOf("@");
    const head = at > 0 ? raw.slice(0, at) : raw;
    return trimLabel(head, 12);
  }
  return trimLabel(seat.provider || seat.id || fallbackProvider, 15) || "gateway";
}

function cleanToolLabel(raw) {
  const s = String(raw ?? "")
    .trim()
    .replace(/^mcp__[^_]+__/, "");
  if (!s) return "";
  return s.length > 12 ? `${s.slice(0, 11)}…` : s;
}

/** Derives unified phase description for either a Direct agent/hook session or a Magpie `Route`. */
export function describeRoute(r, now = Date.now()) {
  if (r?.via === "direct") {
    const provider = canonicalAgentFamily(r.provider || r.agent || "antigravity") || "agent";
    const fallbackName =
      provider === "antigravity"
        ? "Antigravity"
        : provider === "claude"
          ? "Claude Code"
          : provider === "codex"
            ? "Codex"
            : provider === "gemini"
              ? "Gemini"
              : formatAgentName(r.agent || provider);
    const model = formatDirectDisplayName(r.model, fallbackName);
    const agColor = provider === "antigravity" ? AGY_DIRECT_COLOR : agentColor(r.agent || provider);
    const targetLabel = r.folder
      ? `Direct · ${r.folder}`
      : provider === "antigravity"
        ? "Direct · Antigravity"
        : `Direct · ${fallbackName}`;
    const seat = { provider, name: fallbackName };
    const directTps = Number(r.tps) || 0;
    const directApprox = Boolean(r.tpsApprox);
    const speedTag = formatTpsCompact(directTps, directApprox);

    if (!r.done) {
      const toolLabel = cleanToolLabel(r.lastTool);
      const isTool = r.phase === "tool" && Boolean(toolLabel);
      const isPaneWorking = r.phase === "working";
      return {
        via: "direct",
        stage: isTool ? "tool" : "thinking",
        pillMetric: speedTag && (isTool || r.phase === "thinking")
          ? speedTag
          : isTool
            ? "tool"
            : isPaneWorking
              ? "working"
              : "thinking",
        rowMetric: isTool
          ? speedTag
            ? `tool · ${toolLabel} · ${speedTag}`
            : `tool · ${toolLabel}`
          : isPaneWorking
            ? "working…"
            : speedTag
              ? `thinking · ${speedTag}`
              : "thinking…",
        isQuiet: false,
        isError: false,
        isMoved: false,
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: r.iconSpec || null,
        tps: directTps,
        tpsApprox: directApprox,
      };
    }

    if (r.canceled) {
      return {
        via: "direct",
        stage: "gone",
        pillMetric: "canceled",
        rowMetric: "canceled",
        isQuiet: false,
        isError: false,
        isMoved: false,
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: r.iconSpec || null,
        tps: 0,
        tpsApprox: false,
      };
    }

    if (r.error) {
      return {
        via: "direct",
        stage: "bad",
        pillMetric: "✕ error",
        rowMetric: "error",
        isQuiet: false,
        isError: true,
        isMoved: false,
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: r.iconSpec || null,
        tps: 0,
        tpsApprox: false,
      };
    }

    const dur = formatDurationSec(r.ms) || "done";
    return {
      via: "direct",
      stage: "ok",
      pillMetric: speedTag ? `✓ ${speedTag}` : `✓ ${dur}`,
      rowMetric:
        speedTag && dur !== "done"
          ? `✓ ${speedTag} · ${dur}`
          : speedTag
            ? `✓ ${speedTag}`
            : `✓ ${dur}`,
      isQuiet: false,
      isError: false,
      isMoved: false,
      provider,
      targetLabel,
      seat,
      model,
      agColor,
      iconSpec: r.iconSpec || null,
      tps: directTps,
      tpsApprox: directApprox,
    };
  }

  const tries = Array.isArray(r?.tries) ? r.tries : [];
  const lastTry = tries.length > 0 ? tries[tries.length - 1] : null;
  const prevFailedTry =
    tries.length > 0
      ? tries
          .slice(0, lastTry && !lastTry.done ? -1 : tries.length)
          .reverse()
          .find((tr) => tr?.done && !tryOk(tr))
      : null;
  const seat = findSeatForTry(r, lastTry);
  const provider = seat?.provider || r?.provider || "";
  const modelRaw = lastTry?.served || r?.served || lastTry?.model || seat?.model || r?.model || "";
  const model = shortModelName(modelRaw);
  const agColor = agentColor(r?.agent);
  const tps = decodeTokPerSec(r);
  const targetLabel = shortSeatWho(seat, provider);

  if (!r?.done) {
    if (tries.length === 0) {
      const isMasking = r?.phase === "redact";
      return {
        via: "magpie",
        stage: isMasking ? "masking" : "routing",
        pillMetric: isMasking ? "masking…" : "routing…",
        rowMetric: isMasking ? "masking…" : "routing…",
        isQuiet: false,
        isError: false,
        isMoved: false,
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: null,
        tps: 0,
      };
    }

    // Current try failed and Magpie is pivoting to the next candidate seat.
    if (lastTry?.done && !tryOk(lastTry)) {
      const failTag = FAIL_LABELS[lastTry.fail] || (lastTry.status ? `${lastTry.status}` : "retry");
      return {
        via: "magpie",
        stage: "rerouting",
        pillMetric: "retry…",
        rowMetric: `${lastTry.status || ""} ${failTag}`.trim(),
        isQuiet: false,
        isError: true,
        isMoved: true,
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: null,
        tps: 0,
      };
    }

    const contentAt = Number(r?.contentAt) || 0;
    const quietMs = contentAt > 0 ? now - contentAt : 0;
    const isQuiet = contentAt > 0 && quietMs >= LIVE_QUIET_MS;
    if (isQuiet) {
      const quietSec = Math.max(15, Math.round(quietMs / 1000));
      return {
        via: "magpie",
        stage: "quiet",
        pillMetric: "quiet",
        rowMetric: `${quietSec}s quiet`,
        isQuiet: true,
        isError: false,
        isMoved: Boolean(prevFailedTry),
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: null,
        tps: 0,
      };
    }

    const bytes = Number(r?.bytes) || 0;
    if (bytes > 0 || (Number(r?.estTok) || 0) > 0) {
      const est = Number(r?.estTok) || 0;
      const liveTps = computeStreamingTokPerSec(r, now);
      const tokLabel =
        est > 0
          ? `≈${formatCompactTok(est)}t`
          : `${Math.max(1, Math.round(bytes / 1024))}kB`;
      const liveSpeedLabel = formatTpsCompact(liveTps, false);
      return {
        via: "magpie",
        stage: "streaming",
        pillMetric: liveSpeedLabel || tokLabel,
        rowMetric: liveSpeedLabel
          ? est > 0
            ? `${liveSpeedLabel} · ≈${formatCompactTok(est)}t`
            : liveSpeedLabel
          : est > 0
            ? `≈ ${formatCompactTok(est)} tok`
            : tokLabel,
        isQuiet: false,
        isError: false,
        isMoved: Boolean(prevFailedTry),
        provider,
        targetLabel,
        seat,
        model,
        agColor,
        iconSpec: null,
        tps: liveTps,
        tpsApprox: false,
      };
    }

    return {
      via: "magpie",
      stage: "thinking",
      pillMetric: prevFailedTry ? "retry…" : "thinking",
      rowMetric: prevFailedTry ? "rerouted · answering…" : "answering…",
      isQuiet: false,
      isError: false,
      isMoved: Boolean(prevFailedTry),
      provider,
      targetLabel,
      seat,
      model,
      agColor,
      iconSpec: null,
      tps: 0,
    };
  }

  // Completed states: "gone" | "bad" | "moved" | "ok"
  const status = Number(r?.status) || Number(lastTry?.status) || 0;
  if (r?.canceled) {
    return {
      via: "magpie",
      stage: "gone",
      pillMetric: "canceled",
      rowMetric: "canceled",
      isQuiet: false,
      isError: false,
      isMoved: false,
      provider,
      targetLabel,
      seat,
      model,
      agColor,
      iconSpec: null,
      tps,
    };
  }
  const failed =
    (status >= 400 || Boolean(r?.error) || (lastTry && !tryOk(lastTry))) && status !== 200;
  if (failed) {
    const code = status >= 400 ? `${status}` : FAIL_LABELS[lastTry?.fail] || "err";
    return {
      via: "magpie",
      stage: "bad",
      pillMetric: `✕ ${code}`,
      rowMetric: `${status >= 400 ? `${status} · ` : ""}${FAIL_LABELS[lastTry?.fail] || "failed"}`,
      isQuiet: false,
      isError: true,
      isMoved: tries.length > 1,
      provider,
      targetLabel,
      seat,
      model,
      agColor,
      iconSpec: null,
      tps: 0,
    };
  }

  const moved = tries.length > 1;
  const outHint = Number(r?.out) || Number(r?.estTok) || 0;
  const finalTps =
    tps > 0 ? tps : outHint >= 15 ? Math.round(Number(r?._liveTps) || 0) : 0;
  const dur = formatDurationSec(r?.ms);
  const speedTag = formatTpsCompact(finalTps, false);
  const speedOrDur = speedTag || dur || "done";
  return {
    via: "magpie",
    stage: moved ? "moved" : "ok",
    pillMetric: moved ? `↻ ${speedOrDur}` : `✓ ${speedOrDur}`,
    rowMetric:
      speedTag && dur ? `✓ ${speedTag} · ${dur}` : `✓ ${dur || speedOrDur}`,
    isQuiet: false,
    isError: false,
    isMoved: moved,
    provider,
    targetLabel,
    seat,
    model,
    agColor,
    iconSpec: null,
    tps: finalTps,
    tpsApprox: false,
  };
}

function collectRouteTouchKeys(r) {
  const keys = [];
  const push = (val) => {
    const s = String(val ?? "")
      .trim()
      .toLowerCase();
    if (s) keys.push(s);
  };
  push(r?.provider);
  push(canonicalAgentFamily(r?.agent));
  for (const s of r?.order ?? []) {
    push(s?.provider);
    push(s?.id);
    push(s?.name);
  }
  return keys;
}

function buildPillIconCluster(focusPool, focusItem, now, redHex) {
  if (!Array.isArray(focusPool) || focusPool.length === 0) return [];
  if (focusPool.length === 1) {
    const item = focusPool[0];
    const d = describeRoute(item, now);
    const key = d.provider || item.agent;
    const spec = resolveIconSpec(key, d.model, d.iconSpec);
    return [
      {
        id: item.id,
        bucket: spec.bucket,
        key,
        model: d.model,
        iconSpec: d.iconSpec,
        tint: d.isError ? redHex : d.agColor,
        focused: true,
      },
    ];
  }

  const selected = [];
  const seenBuckets = new Set();

  // Pass 1: distinct provider/model brand buckets.
  for (const item of focusPool) {
    if (selected.length >= MAX_PILL_ICONS) break;
    const d = describeRoute(item, now);
    const key = d.provider || item.agent;
    const spec = resolveIconSpec(key, d.model, d.iconSpec);
    if (seenBuckets.has(spec.bucket)) continue;
    seenBuckets.add(spec.bucket);
    selected.push({
      id: item.id,
      bucket: spec.bucket,
      key,
      model: d.model,
      iconSpec: d.iconSpec,
      tint: d.isError ? redHex : d.agColor,
      focused: item.id === focusItem?.id,
    });
  }

  // Pass 2: if concurrent sessions share a provider bucket, differentiate by calling Agent icon.
  if (selected.length < Math.min(MAX_PILL_ICONS, focusPool.length)) {
    for (const item of focusPool) {
      if (selected.length >= MAX_PILL_ICONS) break;
      if (selected.some((s) => s.id === item.id)) continue;
      const d = describeRoute(item, now);
      const agSpec = resolveIconSpec(item.agent, d.model, d.iconSpec);
      if (seenBuckets.has(agSpec.bucket)) continue;
      seenBuckets.add(agSpec.bucket);
      selected.push({
        id: item.id,
        bucket: agSpec.bucket,
        key: item.agent,
        model: d.model,
        iconSpec: d.iconSpec,
        tint: d.isError ? redHex : d.agColor,
        focused: item.id === focusItem?.id,
      });
    }
  }

  if (selected.length > 0 && !selected.some((s) => s.focused)) {
    const focusDesc = describeRoute(focusItem, now);
    const focusBucket = resolveIconSpec(
      focusDesc.provider || focusItem.agent,
      focusDesc.model,
      focusDesc.iconSpec,
    ).bucket;
    const match = selected.find((s) => s.bucket === focusBucket);
    if (match) match.focused = true;
    else selected[0].focused = true;
  }

  return selected;
}

export class LiveRouting {
  constructor(cx, { onQuotaRefresh = null } = {}) {
    this.onQuotaRefresh = onQuotaRefresh;
    this.disposed = false;
    this.sock = null;
    this.agyWatch = null;

    this.pid = null;
    this.seq = 0;
    this.loaded = false;
    this.magpieDetected = false;
    this.gatewayAddr = "127.0.0.1:3425";
    this.routes = new Map();
    this.recentSpeeds = new Map();

    // Direct channels: `agy-live.json` hook telemetry & built-in zero-config Herdr working agents/panes.
    this.agyBooted = false;
    this.agySessions = new Map();
    this.paneAgentsMap = new Map();
    this.paneAgyMap = this.paneAgentsMap;
    this.mockHerdrSnapshot = null;

    this.carouselIdx = 0;
    this.pendingQuotaKeys = new Set();

    this._signalResolve = null;
    this._signalPending = false;

    this.bootTask = null;
    this.lingerTask = null;
    this.stageLingerTask = null;
    this.quietTask = null;
    this.agyStaleTask = null;
    this.agySpeedTask = null;
    this.quotaSyncTask = null;
    this.carouselTask = null;

    this.agySpeedFetchAt = 0;
    this.agySpeedInflight = false;
    this.pendingAgySpeedConvId = "";

    if (!isChecking() && cx?.spawn && cx?.timer) {
      this.startCoordinator(cx);
      this.bootTask = cx.timer.after(80, (asyncCx) => {
        this.bootTask = null;
        if (!this.disposed) {
          this.startStream(asyncCx);
          this.startAgyWatch(asyncCx);
        }
      });
    }
  }

  dispose() {
    this.disposed = true;
    if (this._signalResolve) {
      const r = this._signalResolve;
      this._signalResolve = null;
      r();
    }
    if (this.sock) {
      try {
        this.sock.close();
      } catch (_) {}
      this.sock = null;
    }
    if (this.agyWatch) {
      try {
        this.agyWatch.cancel();
      } catch (_) {}
      this.agyWatch = null;
    }
    for (const key of [
      "bootTask",
      "lingerTask",
      "stageLingerTask",
      "quietTask",
      "agyStaleTask",
      "agySpeedTask",
      "quotaSyncTask",
      "carouselTask",
    ]) {
      if (this[key]) {
        try {
          this[key].cancel();
        } catch (_) {}
        this[key] = null;
      }
    }
  }

  /** Wakes the async timer coordinator safely from any phase (including `render()`). */
  signalCoordinator() {
    this._signalPending = true;
    if (this._signalResolve) {
      const resolve = this._signalResolve;
      this._signalResolve = null;
      resolve();
    }
  }

  startCoordinator(cx) {
    cx.spawn(async (asyncCx) => {
      while (!this.disposed) {
        if (!this._signalPending) {
          await new Promise((resolve) => {
            this._signalResolve = resolve;
          });
        }
        this._signalPending = false;
        if (this.disposed) break;
        this.reconcileTimers(asyncCx);
      }
    });
  }

  dataDirPath() {
    return `${resolveAppHome()}/data/usage-meter`;
  }

  agyLiveFilePath() {
    return `${this.dataDirPath()}/agy-live.json`;
  }

  async resolveGatewayInfo() {
    const gwPath = `${herdr.home()}/.config/magpie/gateway.json`;
    try {
      const exists = await fs.exists(gwPath);
      if (!exists) {
        return { configured: false, addr: "127.0.0.1:3425" };
      }
      const raw = await herdr.readTextFile(gwPath);
      const parsed = safeJsonParse(raw, null);
      if (typeof parsed?.addr === "string" && parsed.addr.trim()) {
        return { configured: true, addr: parsed.addr.trim() };
      }
      return { configured: true, addr: "127.0.0.1:3425" };
    } catch (_) {
      return { configured: false, addr: "127.0.0.1:3425" };
    }
  }

  async pollOnceTcp(addr, wait) {
    const idx = addr.lastIndexOf(":");
    const host = idx > 0 ? addr.slice(0, idx) : "127.0.0.1";
    const port = idx > 0 ? Number(addr.slice(idx + 1)) || 3425 : 3425;
    const sock = await net.connect(host, port);
    if (this.disposed) {
      try {
        sock.close();
      } catch (_) {}
      return null;
    }
    this.sock = sock;
    try {
      const query = `after=${this.seq}${wait ? "&wait=1" : ""}`;
      await sock.write(
        `GET /v1/magpie/trace?${query} HTTP/1.0\r\nHost: ${addr}\r\nAccept: application/json\r\nConnection: close\r\n\r\n`,
      );
      const chunks = [];
      for (;;) {
        const chunk = await sock.read(32768);
        if (chunk === null || this.disposed) break;
        chunks.push(chunk);
      }
      if (this.disposed || chunks.length === 0) return null;
      const raw = concatChunksUtf8(chunks);
      const sep = raw.indexOf("\r\n\r\n");
      const sepLen = sep >= 0 ? 4 : 2;
      const splitAt = sep >= 0 ? sep : raw.indexOf("\n\n");
      if (splitAt < 0) return null;
      const header = raw.slice(0, splitAt);
      if (!/^HTTP\/1\.[01]\s+200\b/.test(header)) return null;
      const body = raw.slice(splitAt + sepLen);
      return safeJsonParse(body, null);
    } finally {
      if (this.sock === sock) this.sock = null;
      try {
        sock.close();
      } catch (_) {}
    }
  }

  async pollOnceFetch(addr) {
    const resp = await fetch(`http://${addr}/v1/magpie/trace?after=${this.seq}`);
    if (!resp.ok) return null;
    return resp.json();
  }

  startStream(cx) {
    cx.spawn(async (asyncCx) => {
      let failCount = 0;
      let gw = await this.resolveGatewayInfo();
      this.gatewayAddr = gw.addr || "127.0.0.1:3425";
      let addrReadAt = Date.now();

      while (!this.disposed && !isChecking()) {
        if (Date.now() - addrReadAt > 30_000 || failCount > 0) {
          gw = await this.resolveGatewayInfo();
          this.gatewayAddr = gw.addr || "127.0.0.1:3425";
          addrReadAt = Date.now();
        }

        if (!gw.configured && failCount > 0) {
          this.magpieDetected = false;
          await asyncCx.sleep(25_000);
          continue;
        }

        let payload = null;
        let usedFallbackFetch = false;
        try {
          payload = await this.pollOnceTcp(gw.addr, this.loaded && this.seq > 0);
        } catch (err) {
          if (this.disposed) break;
          if (/TimedOut|WouldBlock|timed out/i.test(String(err))) {
            continue;
          }
          if (gw.configured) {
            try {
              payload = await this.pollOnceFetch(gw.addr);
              usedFallbackFetch = payload !== null;
            } catch (_) {
              payload = null;
            }
          }
        }

        if (this.disposed) break;

        if (payload && typeof payload === "object") {
          failCount = 0;
          this.magpieDetected = true;
          const changed = this.ingestTracePayload(payload, asyncCx);
          if (changed) {
            asyncCx.notify();
          }
          if (usedFallbackFetch) {
            const hasActive = this.hasActiveRoutes();
            await asyncCx.sleep(hasActive ? 320 : 1_500);
          }
        } else {
          failCount += 1;
          if (!gw.configured) {
            this.magpieDetected = false;
            await asyncCx.sleep(25_000);
          } else {
            const backoffMs = failCount === 1 ? 2_000 : failCount === 2 ? 5_000 : 10_000;
            await asyncCx.sleep(backoffMs);
          }
        }
      }
    });
  }

  startAgyWatch(cx) {
    cx.spawn(async (asyncCx) => {
      const dataDir = this.dataDirPath();
      const filePath = this.agyLiveFilePath();
      try {
        await fs.mkdir(dataDir, { recursive: true });
      } catch (_) {}

      await this.readAndIngestAgyFile(filePath, asyncCx);

      while (!this.disposed && !isChecking()) {
        try {
          const watch = herdr.watchFolder(dataDir);
          this.agyWatch = watch;
          const changed = await watch;
          if (this.agyWatch === watch) this.agyWatch = null;
          if (this.disposed) break;

          const relevant =
            Array.isArray(changed) &&
            changed.some(
              (p) =>
                p === dataDir ||
                String(p).endsWith("/agy-live.json") ||
                String(p).endsWith("\\agy-live.json") ||
                p === "agy-live.json",
            );
          if (relevant) {
            await this.readAndIngestAgyFile(filePath, asyncCx);
          }
        } catch (_) {
          if (this.disposed) break;
          await asyncCx.sleep(2_000);
        }
      }
    });
  }

  async readAndIngestAgyFile(filePath, asyncCx) {
    try {
      const raw = await herdr.readTextFile(filePath);
      if (this.disposed) return;
      const parsed = safeJsonParse(raw, { sessions: {} });
      if (this.ingestAgyLivePayload(parsed, asyncCx)) {
        asyncCx.notify();
      }
    } catch (_) {}
  }

  /** Purges finished items past `STAGE_LINGER_MS` (`6s`) and stuck `agy` sessions past `AGY_STALE_TTL_MS` (`90s`). */
  pruneExpired(now = Date.now()) {
    let removed = false;

    for (const [id, r] of this.routes.entries()) {
      if (r.done && (!r._doneAt || now - r._doneAt >= STAGE_LINGER_MS)) {
        this.routes.delete(id);
        removed = true;
      }
    }

    for (const [sid, s] of this.agySessions.entries()) {
      if (s.done) {
        if (!s._doneAt || now - s._doneAt >= STAGE_LINGER_MS) {
          this.agySessions.delete(sid);
          removed = true;
        }
      } else {
        const upd = Number(s.updatedAt) || Number(s.startedAt) || 0;
        if (upd <= 0 || now - upd > AGY_STALE_TTL_MS) {
          this.agySessions.delete(sid);
          removed = true;
        }
      }
    }

    for (const [pid, p] of this.paneAgentsMap.entries()) {
      if (p.done && (!p._doneAt || now - p._doneAt >= STAGE_LINGER_MS)) {
        this.paneAgentsMap.delete(pid);
        removed = true;
      }
    }

    return removed;
  }

  /** Records a verified/estimated completion tok/s sample for card & channel attribution. */
  recordRecentSpeed({
    keys = [],
    accountUser = "",
    provider = "",
    model = "",
    tps = 0,
    approx = false,
    via = "magpie",
    at = Date.now(),
  }) {
    const rate = Math.round(Number(tps) || 0);
    if (rate < 1 || rate > MAX_PLAUSIBLE_TPS) return;

    const cutoff = at - RECENT_SPEED_TTL_MS;
    for (const [k, item] of this.recentSpeeds.entries()) {
      if (!item || (Number(item.at) || 0) < cutoff) {
        this.recentSpeeds.delete(k);
      }
    }

    const normKeys = [];
    const seen = new Set();
    for (const rawKey of [provider, ...keys]) {
      const k = String(rawKey ?? "")
        .trim()
        .toLowerCase();
      if (k && !seen.has(k)) {
        seen.add(k);
        normKeys.push(k);
      }
    }
    if (normKeys.length === 0) return;

    const normUser = String(accountUser ?? "")
      .trim()
      .toLowerCase();
    const normProv = String(provider || normKeys[0] || "")
      .trim()
      .toLowerCase();
    const slotKey = `${normProv}::${normUser || "*"}`;

    this.recentSpeeds.delete(slotKey);
    this.recentSpeeds.set(slotKey, {
      tps: rate,
      approx: Boolean(approx),
      provider: normProv,
      model: String(model || "").trim(),
      accountUser: normUser,
      via,
      at: Number(at) || Date.now(),
      keys: normKeys,
    });

    while (this.recentSpeeds.size > 48) {
      const oldest = this.recentSpeeds.keys().next().value;
      if (oldest === undefined) break;
      this.recentSpeeds.delete(oldest);
    }
  }

  /** Event-driven debounce + 2.5s cooldown for querying local Magpie's `agy` request log. */
  scheduleAgySpeedEnrich(cx, convId = "") {
    if (this.disposed || isChecking() || !this.magpieDetected || !cx?.timer) return;
    if (convId) this.pendingAgySpeedConvId = convId;
    if (this.agySpeedTask) {
      try {
        this.agySpeedTask.cancel();
      } catch (_) {}
      this.agySpeedTask = null;
    }
    const elapsed = Date.now() - (Number(this.agySpeedFetchAt) || 0);
    const waitMs = Math.max(
      AGY_SPEED_DEBOUNCE_MS,
      elapsed < AGY_SPEED_FETCH_COOLDOWN_MS ? AGY_SPEED_FETCH_COOLDOWN_MS - elapsed : 0,
    );
    this.agySpeedTask = cx.timer.after(waitMs, (tCx) => {
      this.agySpeedTask = null;
      this.fetchAgySpeedFromMagpie(tCx);
    });
  }

  async fetchAgySpeedFromMagpie(cx) {
    if (this.disposed || this.agySpeedInflight || !this.magpieDetected || !cx?.spawn) return;
    const addr = this.gatewayAddr || "127.0.0.1:3425";
    const targetConvId = this.pendingAgySpeedConvId;
    this.agySpeedInflight = true;
    this.agySpeedFetchAt = Date.now();

    cx.spawn(async (asyncCx) => {
      try {
        const resp = await fetch(
          `http://${addr}/v1/magpie/usage/requests?limit=5&agent=agy`,
        );
        if (this.disposed || !resp?.ok) return;
        const data = await resp.json();
        if (this.disposed || !data || typeof data !== "object") return;

        const rows = Array.isArray(data.rows) ? data.rows : [];
        const now = Date.now();
        const isFreshRow = (row, maxAgeMs) => {
          if ((Number(row?.out) || 0) < 15) return false;
          if (!row?.t) return false;
          const tMs = Date.parse(row.t);
          return Number.isFinite(tMs) && now - tMs <= maxAgeMs;
        };
        const row =
          (targetConvId
            ? rows.find((r) => r?.session === targetConvId && isFreshRow(r, 60_000))
            : null) || rows.find((r) => isFreshRow(r, 25_000));
        if (!row) return;

        const out = Number(row.out) || 0;
        const ms = Number(row.ms) || 0;
        const ttft = Number(row.ttft_ms) || 0;
        const decodeMs = ttft > 0 && ms > ttft + 250 ? ms - ttft : 0;

        let tps = 0;
        let approx = false;
        if (decodeMs >= 250) {
          tps = Math.round(out / (decodeMs / 1000));
          approx = false;
        } else if (ms >= 350) {
          tps = Math.round(out / (ms / 1000));
          approx = true;
        }
        if (tps < 1 || tps > MAX_PLAUSIBLE_TPS) return;

        const sid =
          (targetConvId && this.agySessions.has(targetConvId) ? targetConvId : "") ||
          (row.session && this.agySessions.has(row.session) ? row.session : "");
        if (sid) {
          const s = this.agySessions.get(sid);
          if (s) {
            s.tps = tps;
            s.tpsApprox = approx;
            s._magpieSpeedStep = Number(s.stepIdx) || 0;
          }
        }

        this.recordRecentSpeed({
          keys: ["antigravity", "agy"],
          provider: "antigravity",
          model: shortModelName(row.model || "Antigravity"),
          tps,
          approx,
          via: "magpie-log",
          at: now,
        });
        asyncCx.notify();
      } catch (_) {
        // Localhost Magpie log enrichment is strictly best-effort.
      } finally {
        this.agySpeedInflight = false;
      }
    });
  }

  /** Applies `agy-live.json` state (or synthetic test snapshot) with boot history filtering & 90s TTL guard. */
  ingestAgyLivePayload(d, cx = null, now = Date.now()) {
    const wasBooted = this.agyBooted;
    this.agyBooted = true;
    let changed = this.pruneExpired(now);

    const incoming =
      d && typeof d === "object" && d.sessions && typeof d.sessions === "object"
        ? d.sessions
        : {};
    const seenIds = new Set();

    for (const [rawKey, raw] of Object.entries(incoming)) {
      if (!raw || typeof raw !== "object") continue;
      const sid = String(raw.conversationId || rawKey || "").trim();
      if (!sid) continue;
      seenIds.add(sid);

      const prev = this.agySessions.get(sid);
      const isDone = Boolean(raw.done);
      const updatedAt = Number(raw.updatedAt) || now;
      const rawStep = Number(raw.stepIdx) || 0;
      const keepMagpieSpeed =
        Boolean(prev) &&
        !prev.tpsApprox &&
        (Number(prev.tps) || 0) > 0 &&
        prev._magpieSpeedStep === rawStep &&
        (Number(raw.lastOutTokens) || 0) === (Number(prev.lastOutTokens) || 0) &&
        !(isDone && !prev.done);

      if (!isDone) {
        if (now - updatedAt > AGY_STALE_TTL_MS) {
          if (prev) {
            this.agySessions.delete(sid);
            changed = true;
          }
          continue;
        }
        const entry = {
          ...prev,
          ...raw,
          conversationId: sid,
          id: `agy:${sid}`,
          cwd: normalizeCwd(raw.cwd ?? prev?.cwd),
          updatedAt,
          startedAt: Number(raw.startedAt) || Number(prev?.startedAt) || updatedAt,
          done: false,
          _doneAt: 0,
        };
        if (keepMagpieSpeed) {
          entry.tps = prev.tps;
          entry.tpsApprox = false;
          entry._magpieSpeedStep = prev._magpieSpeedStep;
        } else if (prev && prev._magpieSpeedStep !== rawStep) {
          delete entry._magpieSpeedStep;
        }
        this.agySessions.set(sid, entry);
        changed = true;

        if ((Number(entry.tps) || 0) > 0) {
          this.recordRecentSpeed({
            keys: ["antigravity", "agy"],
            provider: "antigravity",
            model: entry.model || "Antigravity",
            tps: entry.tps,
            approx: Boolean(entry.tpsApprox),
            via: "direct",
            at: now,
          });
        }

        const stepAdvanced =
          Boolean(prev) &&
          (rawStep > Number(prev.stepIdx || 0) ||
            (prev.phase === "thinking" && raw.phase === "tool"));
        if (wasBooted && stepAdvanced && this.magpieDetected) {
          this.scheduleAgySpeedEnrich(cx, sid);
        }
      } else {
        // Never import pre-existing historical `done: true` entries on initial boot.
        if (!wasBooted && !prev) continue;

        const rawDoneAt = Number(raw.doneAt) || (wasBooted ? now : 0);
        const doneAt = prev && !prev.done ? now : prev?._doneAt || rawDoneAt;
        if (!doneAt || now - doneAt >= STAGE_LINGER_MS) {
          if (prev) {
            this.agySessions.delete(sid);
            changed = true;
          }
          continue;
        }

        const justCompleted = (prev && !prev.done) || (wasBooted && !prev);
        if (justCompleted) {
          this.pendingQuotaKeys.add("antigravity");
        }

        const entry = {
          ...prev,
          ...raw,
          conversationId: sid,
          id: `agy:${sid}`,
          cwd: normalizeCwd(raw.cwd ?? prev?.cwd),
          done: true,
          _doneAt: doneAt,
          ms:
            Number(raw.ms) ||
            Math.max(0, doneAt - (Number(prev?.startedAt || raw.startedAt) || doneAt)),
        };
        if (keepMagpieSpeed) {
          entry.tps = prev.tps;
          entry.tpsApprox = false;
          entry._magpieSpeedStep = prev._magpieSpeedStep;
        }
        this.agySessions.set(sid, entry);
        changed = true;

        if ((Number(entry.tps) || 0) > 0) {
          this.recordRecentSpeed({
            keys: ["antigravity", "agy"],
            provider: "antigravity",
            model: entry.model || "Antigravity",
            tps: entry.tps,
            approx: Boolean(entry.tpsApprox),
            via: "direct",
            at: doneAt,
          });
        }
        if (wasBooted && justCompleted && this.magpieDetected) {
          this.scheduleAgySpeedEnrich(cx, sid);
        }
      }
    }

    // Any previously active session removed from `agy-live.json` has aged out or stopped.
    for (const [sid, prev] of this.agySessions.entries()) {
      if (!seenIds.has(sid) && !prev.done) {
        this.agySessions.delete(sid);
        changed = true;
      }
    }

    if (cx?.timer) {
      this.reconcileTimers(cx, now);
    } else if (changed) {
      this.signalCoordinator();
    }
    return changed;
  }

  /**
   * Built-in zero-config live watcher for Herdr `panes()` and `agents()` (`status === "working"`).
   * Works out-of-the-box for Claude Code, Codex, Antigravity, Gemini CLI, Cursor, Pi, OpenCode, etc.
   * even without Magpie or external hooks installed!
   */
  syncHerdrPanes(panesInput = null, agentsInput = null, cx = null, now = Date.now()) {
    if (panesInput !== null || agentsInput !== null) {
      this.mockHerdrSnapshot = {
        panes: Array.isArray(panesInput) ? panesInput : [],
        agents: Array.isArray(agentsInput) ? agentsInput : [],
      };
    }

    const panes =
      panesInput !== null
        ? panesInput
        : this.mockHerdrSnapshot
          ? this.mockHerdrSnapshot.panes
          : typeof herdr.panes === "function"
            ? herdr.panes()
            : [];
    const agents =
      agentsInput !== null
        ? agentsInput
        : this.mockHerdrSnapshot
          ? this.mockHerdrSnapshot.agents
          : typeof herdr.agents === "function"
            ? herdr.agents()
            : [];

    const paneByKey = new Map();
    for (const p of Array.isArray(panes) ? panes : []) {
      const k = String(p?.terminal || p?.pane || "");
      if (k) paneByKey.set(k, p);
      if (p?.pane && !paneByKey.has(String(p.pane))) paneByKey.set(String(p.pane), p);
    }

    let changed = false;
    const workingNow = new Map();

    for (const p of Array.isArray(panes) ? panes : []) {
      const desc = extractWorkingAgentDescriptor(p);
      if (!desc) continue;
      const key = String(p.terminal || p.pane || "");
      if (!key) continue;
      const cwd = normalizeCwd(p.cwd);
      workingNow.set(key, {
        key,
        ...desc,
        cwd,
        folder: cwd && cwd !== "/" ? path.basename(cwd) : "",
        title: String(p.title || "").trim(),
      });
    }

    for (const a of Array.isArray(agents) ? agents : []) {
      const desc = extractWorkingAgentDescriptor(a);
      if (!desc) continue;
      const key = String(a.address || a.pane || "");
      if (!key || workingNow.has(key)) continue;
      const linkedPane =
        paneByKey.get(String(a.address || "")) || paneByKey.get(String(a.pane || ""));
      const cwd = normalizeCwd(linkedPane?.cwd);
      const folder =
        cwd && cwd !== "/"
          ? path.basename(cwd)
          : String(a.space_name || a.tab_name || "").trim();
      workingNow.set(key, {
        key,
        ...desc,
        cwd,
        folder,
        title: String(a.title || "").trim(),
      });
    }

    for (const [key, w] of workingNow.entries()) {
      const prev = this.paneAgentsMap.get(key);
      if (!prev || prev.done) {
        this.paneAgentsMap.set(key, {
          id: `herdr-agent:${key}`,
          key,
          family: w.family,
          provider: w.provider,
          agent: w.agent,
          displayModel: w.displayModel,
          iconSpec: w.iconSpec,
          cwd: w.cwd,
          folder: w.folder,
          title: w.title,
          startedAt: now,
          updatedAt: now,
          done: false,
          _doneAt: 0,
          err: false,
        });
        changed = true;
      } else {
        prev.updatedAt = now;
        prev.family = w.family;
        prev.provider = w.provider;
        prev.agent = w.agent;
        prev.displayModel = w.displayModel;
        if (w.iconSpec) prev.iconSpec = w.iconSpec;
        if (w.cwd) prev.cwd = w.cwd;
        if (w.folder) prev.folder = w.folder;
      }
    }

    for (const [key, prev] of this.paneAgentsMap.entries()) {
      if (!prev.done && !workingNow.has(key)) {
        const latestPane = paneByKey.get(key);
        prev.done = true;
        prev._doneAt = now;
        prev.ms = Math.max(0, now - (Number(prev.startedAt) || now));
        prev.err = latestPane?.status === "error";
        if (prev.provider) {
          this.pendingQuotaKeys.add(prev.provider);
        }
        changed = true;
      }
    }

    if (cx?.timer) {
      this.reconcileTimers(cx, now);
    } else if (changed) {
      this.signalCoordinator();
    }
    return changed;
  }

  /** Applies a `GET /v1/magpie/trace` response: discards historical `done: true` on `after=0` sync! */
  ingestTracePayload(d, cx = null, now = Date.now()) {
    if (!d || typeof d !== "object") return false;
    const wasLoaded = this.loaded;
    const nextPid = d.pid ?? d.by?.pid ?? null;
    const nextSeq = Number(d.seq) || 0;

    let changed = this.pruneExpired(now);

    if ((this.pid !== null && nextPid !== null && nextPid !== this.pid) || nextSeq < this.seq) {
      this.routes.clear();
      this.seq = 0;
      this.pid = nextPid;
      this.loaded = false;
      if (cx?.timer) this.reconcileTimers(cx, now);
      else this.signalCoordinator();
      return true;
    }

    this.pid = nextPid;
    this.seq = nextSeq;
    this.loaded = true;

    // Reconcile against `ids` ring buffer so orphaned `!done` routes never hang forever.
    if (Array.isArray(d.ids)) {
      const keep = new Set(d.ids);
      for (const [id, prev] of this.routes.entries()) {
        if (!prev.done && !keep.has(id)) {
          this.routes.delete(id);
          changed = true;
        }
      }
    }

    const incoming = Array.isArray(d.routes) ? d.routes : [];
    for (const raw of incoming) {
      if (!raw || raw.id === undefined || raw.id === null) continue;
      const prev = this.routes.get(raw.id);

      // Initial `after=0` sync strictly drops historical `done: true` routes!
      if (!wasLoaded && raw.done) {
        continue;
      }

      const r = { ...prev, ...raw, via: "magpie" };
      updateRouteSpeedSamples(prev, r, now);

      if (r.done) {
        let shouldRecordSpeed = false;
        if (prev && !prev.done) {
          r._doneAt = now;
          shouldRecordSpeed = true;
          for (const tk of collectRouteTouchKeys(r)) {
            this.pendingQuotaKeys.add(tk);
          }
        } else {
          const started = r.time ? Date.parse(r.time) : NaN;
          const approxEnd = Number.isFinite(started) ? started + (Number(r.ms) || 0) : 0;
          const doneAt = prev?._doneAt || approxEnd || (wasLoaded ? now : 0);
          if (!doneAt || now - doneAt >= STAGE_LINGER_MS) {
            if (prev) {
              this.routes.delete(r.id);
              changed = true;
            }
            continue;
          }
          r._doneAt = doneAt;
          if (wasLoaded && !prev) {
            shouldRecordSpeed = true;
            for (const tk of collectRouteTouchKeys(r)) {
              this.pendingQuotaKeys.add(tk);
            }
          }
        }

        if (shouldRecordSpeed && !r.canceled) {
          const tries = Array.isArray(r.tries) ? r.tries : [];
          const lastTry = tries.length > 0 ? tries[tries.length - 1] : null;
          const status = Number(r.status) || Number(lastTry?.status) || 0;
          const failed =
            (status >= 400 || Boolean(r.error) || (lastTry && !tryOk(lastTry))) && status !== 200;
          if (!failed) {
            const outHint = Number(r.out) || Number(r.estTok) || 0;
            const decodedTps = decodeTokPerSec(r);
            const finalTps =
              decodedTps > 0
                ? decodedTps
                : outHint >= 15
                  ? Math.round(Number(r._liveTps) || 0)
                  : 0;
            if (finalTps > 0) {
              const seat = findSeatForTry(r, lastTry);
              const speedKeys = [
                seat?.id,
                seat?.provider,
                r.provider,
                seat?.name,
              ].filter(Boolean);
              if (speedKeys.length === 0) {
                const fam = canonicalAgentFamily(r.agent);
                if (fam) speedKeys.push(fam);
              }
              const modelRaw =
                lastTry?.served || r.served || lastTry?.model || seat?.model || r.model || "";
              this.recordRecentSpeed({
                keys: speedKeys,
                accountUser: seat?.who || "",
                provider: seat?.provider || r.provider || speedKeys[0] || "",
                model: shortModelName(modelRaw),
                tps: finalTps,
                approx: false,
                via: "magpie",
                at: r._doneAt || now,
              });
            }
          }
        }
      } else {
        r._doneAt = 0;
      }

      this.routes.set(r.id, r);
      changed = true;
    }

    if (this.routes.size > MAX_ROUTES) {
      const sortedIds = [...this.routes.keys()].sort((a, b) => Number(a) - Number(b));
      while (sortedIds.length > MAX_ROUTES) {
        const dropId = sortedIds.shift();
        const item = this.routes.get(dropId);
        if (item && !item.done) break;
        this.routes.delete(dropId);
      }
    }

    if (cx?.timer) {
      this.reconcileTimers(cx, now);
    } else if (changed) {
      this.signalCoordinator();
    }

    return changed;
  }

  /** Collects unified active and lingering (`<6s`) stream items across Hooks, Herdr Agents, and Magpie. */
  collectStreamItems(now = Date.now()) {
    this.pruneExpired(now);

    const activeHookCliCwds = new Set();
    let hasActiveHookCli = false;
    const activeMagpieFamilies = new Set();
    const items = [];

    for (const r of this.routes.values()) {
      if (!r.done) {
        const fam = canonicalAgentFamily(r.agent);
        if (fam) activeMagpieFamilies.add(fam);
      }
      const parsedTime = r.time ? Date.parse(r.time) : NaN;
      items.push({
        ...r,
        via: "magpie",
        _sortKey: Number.isFinite(parsedTime) ? parsedTime : Number(r.id) || 0,
      });
    }

    for (const s of this.agySessions.values()) {
      if (!s.done && s.surface === "agy-cli") {
        hasActiveHookCli = true;
        const norm = normalizeCwd(s.cwd);
        if (norm) activeHookCliCwds.add(norm);
      }
      items.push({
        id: s.id || `agy:${s.conversationId}`,
        _sortKey: Number(s.startedAt) || Number(s.updatedAt) || 0,
        via: "direct",
        provider: "antigravity",
        agent: s.agent || "Antigravity",
        surface: s.surface || "antigravity",
        cwd: s.cwd || "",
        folder: s.folder || "",
        model: s.model || "Antigravity",
        phase: s.phase || "thinking",
        lastTool: s.lastTool || "",
        done: Boolean(s.done),
        _doneAt: Number(s._doneAt) || 0,
        ms: Number(s.ms) || 0,
        tps: Number(s.tps) || 0,
        tpsApprox: Boolean(s.tpsApprox),
        error: s.err ? s.terminationReason || "error" : "",
        canceled: Boolean(s.canceled),
      });
    }

    for (const p of this.paneAgentsMap.values()) {
      // Deduplicate against richer telemetry when `agy-hook.py` or Magpie is actively reporting the same session.
      if (p.family === "antigravity" && hasActiveHookCli) {
        if (!p.cwd || activeHookCliCwds.size === 0 || activeHookCliCwds.has(p.cwd)) {
          continue;
        }
      }
      if (!p.done && p.family && activeMagpieFamilies.has(p.family)) {
        continue;
      }

      items.push({
        id: p.id,
        _sortKey: Number(p.startedAt) || 0,
        via: "direct",
        provider: p.provider || p.family || "agent",
        agent: p.agent || "Agent",
        surface: "herdr-pane",
        cwd: p.cwd || "",
        folder: p.folder || "",
        model: p.displayModel || p.agent || "Agent",
        iconSpec: p.iconSpec || null,
        phase: "working",
        lastTool: "",
        done: Boolean(p.done),
        _doneAt: Number(p._doneAt) || 0,
        ms: Number(p.ms) || 0,
        error: p.err ? "error" : "",
        canceled: false,
      });
    }

    const active = items
      .filter((it) => !it.done)
      .sort((a, b) => a._sortKey - b._sortKey || String(a.id).localeCompare(String(b.id)));

    const pillLingering = items
      .filter(
        (it) =>
          it.done &&
          !BACKGROUND_NOISE_KINDS.has(String(it.kind ?? "")) &&
          it._doneAt > 0 &&
          now - it._doneAt < PILL_LINGER_MS,
      )
      .sort((a, b) => b._doneAt - a._doneAt);

    const stageLingering = items
      .filter(
        (it) =>
          it.done &&
          !BACKGROUND_NOISE_KINDS.has(String(it.kind ?? "")) &&
          it._doneAt > 0 &&
          now - it._doneAt < STAGE_LINGER_MS,
      )
      .sort((a, b) => b._doneAt - a._doneAt);

    return { active, pillLingering, stageLingering };
  }

  /** Central zero-idle-CPU timer manager: starts/cancels carousel (`N>=2`), linger, quiet, 90s TTL, and quota sync. */
  reconcileTimers(cx, now = Date.now()) {
    if (this.disposed || !cx?.timer) return;

    const { active, pillLingering, stageLingering } = this.collectStreamItems(now);
    const primaryActive = active.filter(
      (r) => !BACKGROUND_NOISE_KINDS.has(String(r.kind ?? "")),
    );
    const focusCount = primaryActive.length > 0 ? primaryActive.length : active.length;

    // 1. Focus Carousel Timer: strictly running iff `focusCount >= 2` (0% CPU when idle or single session).
    if (focusCount >= 2) {
      if (!this.carouselTask) {
        this.carouselTask = cx.timer.every(CAROUSEL_PERIOD_MS, (tCx) => {
          if (this.disposed) return;
          const cur = this.collectStreamItems(Date.now()).active;
          const curPrimary = cur.filter(
            (r) => !BACKGROUND_NOISE_KINDS.has(String(r.kind ?? "")),
          );
          const cnt = curPrimary.length > 0 ? curPrimary.length : cur.length;
          if (cnt < 2) {
            if (this.carouselTask) {
              this.carouselTask.cancel();
              this.carouselTask = null;
            }
            this.carouselIdx = 0;
            tCx.notify();
            return;
          }
          this.carouselIdx = (this.carouselIdx + 1) >>> 0;
          tCx.notify();
        });
      }
    } else if (this.carouselTask) {
      this.carouselTask.cancel();
      this.carouselTask = null;
      this.carouselIdx = 0;
    }

    // 2. Top-bar Pill Linger (`2.5s`)
    if (this.lingerTask) {
      this.lingerTask.cancel();
      this.lingerTask = null;
    }
    if (active.length === 0 && pillLingering.length > 0) {
      let maxRem = 0;
      for (const it of pillLingering) {
        maxRem = Math.max(maxRem, PILL_LINGER_MS - (now - it._doneAt));
      }
      this.lingerTask = cx.timer.after(Math.max(40, Math.round(maxRem + 50)), (tCx) => {
        this.lingerTask = null;
        tCx.notify();
      });
    }

    // 3. Stage Afterglow Purge (`6.0s`)
    if (this.stageLingerTask) {
      this.stageLingerTask.cancel();
      this.stageLingerTask = null;
    }
    if (stageLingering.length > 0) {
      let soonestRem = Infinity;
      for (const it of stageLingering) {
        soonestRem = Math.min(soonestRem, STAGE_LINGER_MS - (now - it._doneAt));
      }
      if (Number.isFinite(soonestRem)) {
        this.stageLingerTask = cx.timer.after(
          Math.max(50, Math.round(soonestRem + 60)),
          (tCx) => {
            this.stageLingerTask = null;
            this.pruneExpired(Date.now());
            this.reconcileTimers(tCx, Date.now());
            tCx.notify();
          },
        );
      }
    }

    // 4. Antigravity 90s Anti-Stuck Heartbeat Watchdog
    if (this.agyStaleTask) {
      this.agyStaleTask.cancel();
      this.agyStaleTask = null;
    }
    let soonestAgyTtl = Infinity;
    for (const s of this.agySessions.values()) {
      if (s.done) continue;
      const upd = Number(s.updatedAt) || Number(s.startedAt) || now;
      const rem = AGY_STALE_TTL_MS - (now - upd);
      soonestAgyTtl = Math.min(soonestAgyTtl, rem);
    }
    if (Number.isFinite(soonestAgyTtl)) {
      this.agyStaleTask = cx.timer.after(
        Math.max(100, Math.round(soonestAgyTtl + 80)),
        (tCx) => {
          this.agyStaleTask = null;
          this.pruneExpired(Date.now());
          this.reconcileTimers(tCx, Date.now());
          tCx.notify();
        },
      );
    }

    // 5. Magpie 15s Quiet Transition Watchdog
    if (this.quietTask) {
      this.quietTask.cancel();
      this.quietTask = null;
    }
    let soonestQuiet = Infinity;
    for (const r of this.routes.values()) {
      if (r.done) continue;
      const contentAt = Number(r.contentAt) || 0;
      if (contentAt <= 0) continue;
      const elapsed = now - contentAt;
      if (elapsed < LIVE_QUIET_MS) {
        soonestQuiet = Math.min(soonestQuiet, LIVE_QUIET_MS - elapsed + 60);
      }
    }
    if (Number.isFinite(soonestQuiet)) {
      this.quietTask = cx.timer.after(Math.max(120, Math.round(soonestQuiet)), (tCx) => {
        this.quietTask = null;
        this.reconcileTimers(tCx, Date.now());
        tCx.notify();
      });
    }

    // 6. Post-Completion Quota Refresh Sync (`400ms` debounce)
    if (this.pendingQuotaKeys.size > 0 && typeof this.onQuotaRefresh === "function") {
      if (this.quotaSyncTask) this.quotaSyncTask.cancel();
      this.quotaSyncTask = cx.timer.after(QUOTA_SYNC_DELAY_MS, (tCx) => {
        this.quotaSyncTask = null;
        const keys = [...this.pendingQuotaKeys];
        this.pendingQuotaKeys.clear();
        this.onQuotaRefresh(tCx, { keys });
      });
    }
  }

  hasActiveRoutes(now = Date.now()) {
    return this.collectStreamItems(now).active.length > 0;
  }

  /** Picks the active (single or carousel-focused concurrent) or `<2.5s` lingering state for `#panel-usage`. */
  pickPillState(now = Date.now(), redHex = "#e5534b") {
    const { active, pillLingering } = this.collectStreamItems(now);
    if (active.length > 0) {
      const primary = active.filter((r) => !BACKGROUND_NOISE_KINDS.has(String(r.kind ?? "")));
      const focusPool = primary.length > 0 ? primary : active;
      const focusIdx = focusPool.length >= 2 ? this.carouselIdx % focusPool.length : 0;
      const lead = focusPool[focusIdx] ?? focusPool[0];
      const desc = describeRoute(lead, now);
      const icons = buildPillIconCluster(focusPool, lead, now, redHex);
      return {
        route: lead,
        desc,
        icons,
        concurrentCount: focusPool.length,
        lingering: false,
      };
    }

    if (pillLingering.length > 0) {
      const lead = pillLingering[0];
      const desc = describeRoute(lead, now);
      const icons = buildPillIconCluster([lead], lead, now, redHex);
      return {
        route: lead,
        desc,
        icons,
        concurrentCount: 1,
        lingering: true,
      };
    }

    return null;
  }

  /**
   * Generic live-activity matcher for any built-in or custom provider card / channel pill.
   * Matches active Magpie routes AND zero-config Herdr working agents / hooks against `pattern`.
   */
  getActiveForMatch(pattern, accountUser = null, now = Date.now()) {
    if (!pattern) return null;
    const normUser = accountUser ? String(accountUser).trim().toLowerCase() : "";
    const { active } = this.collectStreamItems(now);

    for (let idx = active.length - 1; idx >= 0; idx -= 1) {
      const item = active[idx];
      if (item.via === "magpie") {
        const tries = Array.isArray(item.tries) ? item.tries : [];
        const lastTry = tries.length > 0 ? tries[tries.length - 1] : null;
        const seat = findSeatForTry(item, lastTry);
        const candidates = [
          seat?.id,
          seat?.provider,
          item.provider,
          seat?.name,
          canonicalAgentFamily(item.agent),
        ].filter(Boolean);

        const matched = candidates.some((c) => matchesLivePattern(c, pattern));
        if (!matched) continue;
        if (normUser) {
          const seatWho = String(seat?.who ?? "").trim().toLowerCase();
          if (seatWho && seatWho !== normUser) continue;
        }
        const desc = describeRoute(item, now);
        return {
          color: desc.agColor,
          model: desc.model,
          metric: desc.pillMetric,
          isQuiet: desc.isQuiet,
          tps: Number(desc.tps) || 0,
          tpsApprox: Boolean(desc.tpsApprox),
          channel: seat?.id || seat?.provider || item.provider || "",
        };
      } else {
        const candidates = [
          item.provider,
          canonicalAgentFamily(item.agent),
          item.agent,
        ].filter(Boolean);
        if (candidates.some((c) => matchesLivePattern(c, pattern))) {
          const desc = describeRoute(item, now);
          return {
            color: desc.agColor,
            model: desc.model,
            metric: desc.pillMetric,
            isQuiet: false,
            tps: Number(desc.tps) || 0,
            tpsApprox: Boolean(desc.tpsApprox),
            channel: item.provider || "",
          };
        }
      }
    }
    return null;
  }

  /** Returns most recent tok/s observation within `RECENT_SPEED_TTL_MS` matching `pattern` / `accountUser`. */
  getRecentSpeedForMatch(pattern, accountUser = null, now = Date.now()) {
    if (!pattern || !this.recentSpeeds || this.recentSpeeds.size === 0) return null;
    const normUser = accountUser ? String(accountUser).trim().toLowerCase() : "";
    let best = null;
    for (const entry of this.recentSpeeds.values()) {
      if (!entry || (Number(entry.tps) || 0) <= 0) continue;
      if (now - (Number(entry.at) || 0) > RECENT_SPEED_TTL_MS) continue;
      if (!entry.keys.some((k) => matchesLivePattern(k, pattern))) continue;
      if (normUser && entry.accountUser && entry.accountUser !== normUser) continue;
      if (!best || entry.at > best.at) {
        best = entry;
      }
    }
    if (!best) return null;
    return {
      tps: best.tps,
      approx: Boolean(best.approx),
      model: best.model,
      at: best.at,
      via: best.via,
    };
  }

  getActiveForAntigravity(_cardUser = "*", now = Date.now()) {
    return this.getActiveForMatch("antigravity", null, now);
  }

  getActiveForAccount(provider, cardUser, now = Date.now()) {
    return this.getActiveForMatch(provider, cardUser, now);
  }

  /** Renders the top-right routing pill or the compact Quartz sidebar row. */
  renderTopBarTrigger(t, { open, placement, stop, onHover, onClick }) {
    const now = Date.now();
    this.syncHerdrPanes(null, null, null, now);

    const redHex = validGpuiColor(t.blocked, "#e5534b");
    const amberHex = validGpuiColor(t.working, "#d99b26");
    const greenHex = validGpuiColor(t.done, "#3fb950");
    const pill = this.pickPillState(now, redHex);
    if (placement === "sidebar-bottom") {
      return this.renderQuartzSidebarTrigger(t, {
        open,
        stop,
        onHover,
        onClick,
        pill,
        redHex,
        amberHex,
        greenHex,
      });
    }

    const zoom = Number(herdr.settings()?.zoom) || 1;

    // The block around the button sizes itself to this (main.js).
    if (!pill) {
      this.triggerWidth = IDLE_PILL_WIDTH;
      return h_flex()
        .id("panel-usage")
        .h(26)
        .w(IDLE_PILL_WIDTH)
        .spring("width", { response: 240, damping: 0.88 })
        .px(8)
        .gap(5)
        .flex_none()
        .items_center()
        .justify_center()
        .relative()
        .overflow_hidden()
        .rounded(6)
        .text_size(12)
        .cursor_pointer()
        .bg(open ? t.selected : t.chrome)
        .text_color(open ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_hover(onHover)
        .on_click(onClick)
        .child(svg("mods/usage-meter/usage.svg").size(14).flex_none())
        .child("Usage");
    }

    const { desc, icons, concurrentCount, lingering } = pill;
    const isMulti = !lingering && concurrentCount >= 2;
    const accentHex = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : lingering && desc.stage === "ok"
          ? greenHex
          : desc.agColor;

    // Quantize width in 8px buckets so streaming token counts & carousel turns never jitter.
    const extraIconsPx = Math.max(0, icons.length - 1) * 16;
    const modelSlotPx = Math.min(100, Math.max(52, Math.ceil((desc.model.length * 6.8) / 8) * 8));
    const activePx = Math.min(
      264,
      Math.max(
        172,
        16 + 6 + 14 + extraIconsPx + modelSlotPx + 60 + (isMulti ? 26 : 0) + 14,
      ),
    );

    this.triggerWidth = activePx;
    const showShimmer = !lingering && !desc.isQuiet;
    const pulseDot = !lingering && !desc.isQuiet;

    const metricColor = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : lingering && desc.stage === "ok"
          ? greenHex
          : t.muted;

    const borderHex = open ? hexAlpha(accentHex, 0.92) : hexAlpha(accentHex, 0.58);
    const bgHex = open ? hexAlpha(accentHex, 0.22) : hexAlpha(accentHex, 0.1);

    const root = h_flex()
      .id("panel-usage")
      .h(26)
      .w(activePx)
      .max_w_full()
      .spring("width", { response: 240, damping: 0.88 })
      .flex_none()
      .items_center()
      .relative()
      .overflow_hidden()
      .rounded(6)
      .border(1)
      .border_color(borderHex)
      .bg(bgHex)
      .cursor_pointer()
      .hover((s) => s.bg(hexAlpha(accentHex, open ? 0.26 : 0.18)))
      .on_mouse_down("left", stop)
      .on_hover(onHover)
      .on_click(onClick);

    if (showShimmer) {
      const c0 = hexAlpha(accentHex, 0);
      const cMid = hexAlpha(accentHex, 0.24);
      const leftBeam = Background.linear_gradient(90, c0, cMid).color_space("oklab");
      const rightBeam = Background.linear_gradient(90, cMid, c0).color_space("oklab");
      root.child(
        h_flex()
          .id("usage-pill-shimmer")
          .absolute()
          .top(0)
          .left(0)
          .w(64)
          .h(26)
          .loop("left", {
            from: Math.round(-64 * zoom),
            to: Math.round(activePx * zoom),
            period: 1500,
            easing: "linear",
          })
          .child(globalThis.window.paint_path(FULL_RECT, leftBeam).w(32).h_full())
          .child(globalThis.window.paint_path(FULL_RECT, rightBeam).w(32).h_full()),
      );
    }

    const dotEl = div()
      .id("usage-pill-dot")
      .size(6)
      .rounded_full()
      .flex_none()
      .bg(accentHex)
      .when(pulseDot, (el) =>
        el.loop("opacity", { from: 0.32, to: 1.0, period: 1100, easing: "ease-in-out" }),
      );

    const iconClusterEl = h_flex()
      .id("usage-pill-icons")
      .items_center()
      .gap(3)
      .flex_none()
      .children(
        icons.map((ic, idx) =>
          div()
            .id(`usage-pill-icon-${idx}`)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .when(icons.length > 1, (el) =>
              el
                .size(16)
                .rounded(4)
                .bg(ic.focused ? hexAlpha(ic.tint, 0.18) : hexAlpha(t.foreground, 0.05))
                .opacity(ic.focused ? 1.0 : 0.84),
            )
            .child(renderBrandIcon(ic.key, ic.model, 13, ic.tint, ic.iconSpec)),
        ),
      );

    return root.child(
      h_flex()
        .size_full()
        .px(8)
        .gap(5)
        .items_center()
        .justify_between()
        .min_w(0)
        .child(
          h_flex()
            .items_center()
            .gap(5)
            .min_w(0)
            .flex_1()
            .child(dotEl)
            .child(iconClusterEl)
            .child(
              div()
                .min_w(0)
                .flex_1()
                .truncate()
                .text_size(11.5)
                .font_weight(500)
                .text_color(t.foreground)
                .child(desc.model),
            ),
        )
        .child(
          h_flex()
            .items_center()
            .justify_end()
            .gap(4)
            .flex_none()
            .child(
              div()
                .min_w(52)
                .text_right()
                .text_size(10.5)
                .font_weight(500)
                .text_color(metricColor)
                .child(desc.pillMetric),
            )
            .when(isMulti, (el) =>
              el.child(
                div()
                  .id("usage-pill-count")
                  .px(4.5)
                  .py(1)
                  .rounded(4)
                  .bg(hexAlpha(accentHex, 0.22))
                  .text_size(9.5)
                  .font_weight(600)
                  .text_color(accentHex)
                  .child(`×${concurrentCount}`),
              ),
            ),
        ),
    );
  }

  renderQuartzSidebarTrigger(t, { open, stop, onHover, onClick, pill, redHex, amberHex, greenHex }) {
    if (!pill) {
      return h_flex()
        .id("panel-usage")
        .w_full()
        .h(30)
        .px(8)
        .gap(8)
        .items_center()
        .rounded(10)
        .cursor_pointer()
        .bg(open ? t.selected : t.chrome)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_hover(onHover)
        .on_click(onClick)
        .child(
          svg("mods/usage-meter/usage.svg")
            .size(14)
            .flex_none()
            .text_color(open ? t.foreground : t.muted),
        )
        .child(
          div()
            .flex_1()
            .text_size(12.3)
            .text_color(open ? t.foreground : t.muted)
            .child("Usage"),
        )
        .child(svg("mods/chat/icons/chevron-up.svg").size(11).flex_none().text_color(t.dim));
    }

    const { desc, icons = [], concurrentCount, lingering } = pill;
    const isMulti = !lingering && concurrentCount >= 2;
    const zoom = Number(herdr.settings()?.zoom) || 1;
    const showShimmer = !lingering && !desc.isQuiet;
    const pulseDot = !lingering && !desc.isQuiet;
    const accentHex = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : lingering && desc.stage === "ok"
          ? greenHex
          : desc.agColor;
    const metricColor = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : lingering && desc.stage === "ok"
          ? greenHex
          : accentHex;

    const root = h_flex()
      .id("panel-usage")
      .w_full()
      .h(30)
      .items_center()
      .relative()
      .overflow_hidden()
      .rounded(10)
      .cursor_pointer()
      .bg(open ? t.selected : hexAlpha(accentHex, 0.09))
      .hover((s) => s.bg(hexAlpha(accentHex, open ? 0.2 : 0.15)))
      .on_mouse_down("left", stop)
      .on_hover(onHover)
      .on_click(onClick);

    if (showShimmer) {
      const c0 = hexAlpha(accentHex, 0);
      const cMid = hexAlpha(accentHex, 0.18);
      const leftBeam = Background.linear_gradient(90, c0, cMid).color_space("oklab");
      const rightBeam = Background.linear_gradient(90, cMid, c0).color_space("oklab");
      root.child(
        h_flex()
          .id("usage-pill-shimmer")
          .absolute()
          .top(0)
          .left(0)
          .w(72)
          .h(30)
          .loop("left", {
            from: Math.round(-72 * zoom),
            to: Math.round(240 * zoom),
            period: 1600,
            easing: "linear",
          })
          .child(globalThis.window.paint_path(FULL_RECT, leftBeam).w(36).h_full())
          .child(globalThis.window.paint_path(FULL_RECT, rightBeam).w(36).h_full()),
      );
    }

    const dotEl = div()
      .id("usage-pill-dot")
      .size(6)
      .rounded_full()
      .flex_none()
      .bg(accentHex)
      .when(pulseDot, (el) =>
        el.loop("opacity", { from: 0.3, to: 1.0, period: 1000, easing: "ease-in-out" }),
      );

    const visibleIcons = icons.slice(0, 2);
    const iconClusterEl = visibleIcons.length
      ? h_flex()
        .id("usage-pill-icons")
        .items_center()
        .gap(3)
        .flex_none()
        .children(
          visibleIcons.map((ic, idx) =>
            div()
              .id(`usage-pill-icon-${idx}`)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .child(renderBrandIcon(ic.key, ic.model, 13, ic.tint, ic.iconSpec)),
          ),
        )
      : renderBrandIcon(desc.provider || pill.route?.agent, desc.model, 13, accentHex, desc.iconSpec);

    return root.child(
      h_flex()
        .size_full()
        .px(8)
        .gap(6)
        .items_center()
        .min_w(0)
        .child(dotEl)
        .child(iconClusterEl)
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(12)
            .text_color(t.foreground)
            .child(desc.model),
        )
        .child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(metricColor)
            .child(desc.pillMetric),
        )
        .when(isMulti, (el) =>
          el.child(
            div()
              .id("usage-pill-count")
              .flex_none()
              .flex()
              .items_center()
              .px(5)
              .h(16)
              .rounded(6)
              .bg(hexAlpha(accentHex, 0.16))
              .text_size(10)
              .font_weight(600)
              .text_color(accentHex)
              .child(`×${concurrentCount}`),
          ),
        ),
    );
  }

  /** Renders a single concurrent lane: `[Agent/Session] ──●──▶ [Magpie | Direct] ──●──▶ [Provider · Model · Metric]`. */
  renderStageLane(item, idx, now, zoom, t) {
    const desc = describeRoute(item, now);
    const isLive = !item.done;
    const isDirect = desc.via === "direct";

    const redHex = validGpuiColor(t.blocked, "#e5534b");
    const amberHex = validGpuiColor(t.working, "#d99b26");
    const greenHex = validGpuiColor(t.done, "#3fb950");

    const laneHex = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : !isLive && desc.stage === "ok"
          ? greenHex
          : desc.agColor;

    const srcHex = desc.agColor;
    const leftFlow = isLive && !desc.isQuiet;
    const rightFlow =
      isLive && !desc.isQuiet && desc.stage !== "masking" && desc.stage !== "routing";
    const rightReroute = desc.stage === "rerouting";

    const leftLineHex = isLive ? hexAlpha(srcHex, 0.55) : hexAlpha(laneHex, 0.32);
    const rightLineHex = isLive
      ? hexAlpha(rightReroute ? redHex : laneHex, 0.55)
      : hexAlpha(laneHex, 0.32);

    const hubBorder = isLive ? hexAlpha(laneHex, 0.68) : hexAlpha(laneHex, 0.35);
    const hubBg = isDirect ? hexAlpha(srcHex, isLive ? 0.15 : 0.07) : t.popover;

    const dstDotHex = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : !isLive
          ? greenHex
          : laneHex;
    const metricHex = desc.isError
      ? redHex
      : desc.isQuiet || desc.stage === "moved"
        ? amberHex
        : !isLive
          ? greenHex
          : srcHex;

    return h_flex()
      .id(`stage-lane-${idx}`)
      .w_full()
      .flex_none()
      .items_center()
      .min_w(0)
      .child(
        // 1. Left Session / Agent capsule (strictly colored by this session's own agent color)
        h_flex()
          .id(`stage-lane-${idx}-src`)
          .w(76)
          .h(26)
          .flex_none()
          .px(6)
          .gap(4)
          .items_center()
          .min_w(0)
          .rounded(6)
          .border(1)
          .border_color(isLive ? hexAlpha(srcHex, 0.72) : hexAlpha(srcHex, 0.36))
          .bg(isLive ? hexAlpha(srcHex, 0.14) : t.surface)
          .child(renderBrandIcon(item.agent, "", 12, isLive ? srcHex : t.foreground, desc.iconSpec))
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(10)
              .font_weight(isLive ? 600 : 500)
              .text_color(isLive ? t.foreground : t.muted)
              .child(formatAgentName(item.agent)),
          ),
      )
      .child(
        // 2. Left pulse track (`Session ──●──▶ Hub`)
        div()
          .id(`stage-lane-${idx}-track-l`)
          .w(18)
          .h(22)
          .flex_none()
          .relative()
          .overflow_hidden()
          .flex()
          .items_center()
          .justify_center()
          .child(div().w_full().h(2).rounded(1).bg(leftLineHex))
          .when(leftFlow, (el) =>
            el.child(
              div()
                .id(`stage-lane-${idx}-orb-l`)
                .absolute()
                .top(8.5)
                .left(1)
                .size(5)
                .rounded_full()
                .bg(srcHex)
                .loop("left", {
                  from: Math.round(1 * zoom),
                  to: Math.round(12 * zoom),
                  period: 800,
                  easing: "ease-in-out",
                }),
            ),
          )
          .when(isLive && desc.isQuiet, (el) =>
            el.child(div().absolute().top(8.5).left(6.5).size(5).rounded_full().bg(amberHex)),
          ),
      )
      .child(
        // 3. Center Hub badge (`Magpie` vs `Direct`)
        h_flex()
          .id(`stage-lane-${idx}-hub`)
          .w(52)
          .h(22)
          .flex_none()
          .px(4)
          .gap(3)
          .items_center()
          .justify_center()
          .rounded(11)
          .border(1)
          .border_color(hubBorder)
          .bg(hubBg)
          .child(
            isDirect
              ? div()
                  .size(5)
                  .rounded_full()
                  .flex_none()
                  .bg(srcHex)
                  .when(isLive, (el) =>
                    el.loop("opacity", {
                      from: 0.35,
                      to: 1.0,
                      period: 1100,
                      easing: "ease-in-out",
                    }),
                  )
              : svg("mods/usage-meter/magpie.svg")
                  .size(11)
                  .flex_none()
                  .text_color(isLive ? laneHex : t.foreground),
          )
          .child(
            div()
              .text_size(9.5)
              .font_weight(600)
              .text_color(isDirect ? srcHex : isLive ? t.foreground : t.muted)
              .child(isDirect ? "Direct" : "Magpie"),
          ),
      )
      .child(
        // 4. Right pulse track (`Hub ──●──▶ Target Provider`)
        div()
          .id(`stage-lane-${idx}-track-r`)
          .w(18)
          .h(22)
          .flex_none()
          .relative()
          .overflow_hidden()
          .flex()
          .items_center()
          .justify_center()
          .child(div().w_full().h(2).rounded(1).bg(rightLineHex))
          .when(rightFlow, (el) =>
            el.child(
              div()
                .id(`stage-lane-${idx}-orb-r`)
                .absolute()
                .top(8.5)
                .left(1)
                .size(5)
                .rounded_full()
                .bg(rightReroute ? redHex : laneHex)
                .loop("left", {
                  from: rightReroute ? Math.round(12 * zoom) : Math.round(1 * zoom),
                  to: rightReroute ? Math.round(1 * zoom) : Math.round(12 * zoom),
                  period: rightReroute ? 620 : 860,
                  easing: "ease-in-out",
                }),
            ),
          )
          .when(isLive && desc.isQuiet, (el) =>
            el.child(div().absolute().top(8.5).left(10).size(5).rounded_full().bg(amberHex)),
          ),
      )
      .child(
        // 5. Right Target Provider · Model · Live Status capsule
        v_flex()
          .id(`stage-lane-${idx}-dst`)
          .flex_1()
          .min_w(0)
          .px(6)
          .py(3)
          .gap(1)
          .rounded(6)
          .border(1)
          .border_color(
            desc.isError
              ? hexAlpha(redHex, 0.72)
              : isLive
                ? hexAlpha(laneHex, 0.72)
                : hexAlpha(laneHex, 0.4),
          )
          .bg(
            desc.isError
              ? hexAlpha(redHex, 0.13)
              : isLive
                ? hexAlpha(laneHex, 0.12)
                : t.surface,
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .min_w(0)
              .child(
                div()
                  .id(`stage-lane-${idx}-dst-dot`)
                  .size(5)
                  .rounded_full()
                  .flex_none()
                  .bg(dstDotHex)
                  .when(isLive && !desc.isQuiet, (el) =>
                    el.loop("opacity", {
                      from: 0.3,
                      to: 1.0,
                      period: 1000,
                      easing: "ease-in-out",
                    }),
                  ),
              )
              .child(
                renderBrandIcon(
                  desc.provider || item.agent,
                  desc.model,
                  11,
                  desc.isError ? redHex : laneHex,
                  desc.iconSpec,
                ),
              )
              .child(
                div()
                  .min_w(0)
                  .flex_1()
                  .truncate()
                  .text_size(10)
                  .font_weight(600)
                  .text_color(desc.isError ? redHex : t.foreground)
                  .child(desc.model),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(4)
              .min_w(0)
              .child(
                div()
                  .min_w(0)
                  .flex_1()
                  .truncate()
                  .text_size(9.5)
                  .text_color(t.muted)
                  .child(desc.targetLabel),
              )
              .child(
                div()
                  .flex_none()
                  .text_size(9.5)
                  .font_weight(500)
                  .text_color(metricHex)
                  .child(desc.rowMetric),
              ),
          ),
      );
  }

  /** Renders the pure real-time `Live Routing` block (multi-lane concurrent stage, zero historical trace list). */
  renderStageSection(t) {
    const now = Date.now();
    this.syncHerdrPanes(null, null, null, now);

    const zoom = Number(herdr.settings()?.zoom) || 1;
    const { active, stageLingering } = this.collectStreamItems(now);

    const greenHex = validGpuiColor(t.done, "#3fb950");

    const isLive = active.length > 0;
    const isLit = !isLive && stageLingering.length > 0;

    // Active lanes always take priority; `<6s` afterglow lanes only fill remaining slots when <4 active.
    const combined = [...active, ...stageLingering];
    const shownLanes = combined.slice(0, MAX_STAGE_LANES);
    const overflowActive = Math.max(0, active.length - MAX_STAGE_LANES);

    const leadDesc = shownLanes[0] ? describeRoute(shownLanes[0], now) : null;
    const headerAccent = isLive ? leadDesc?.agColor || AGENT_PALETTE[5] : isLit ? greenHex : t.dim;
    const summaryText = isLive
      ? active.length === 1
        ? "1 active"
        : `${active.length} concurrent`
      : isLit
        ? "Just finished"
        : "Idle";

    return v_flex()
      .id("live-routing-section")
      .w_full()
      .flex_none()
      .gap(6)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .px(2)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                div()
                  .id("live-routing-hdr-dot")
                  .size(6)
                  .rounded_full()
                  .bg(headerAccent)
                  .when(isLive, (el) =>
                    el.loop("opacity", {
                      from: 0.35,
                      to: 1.0,
                      period: 1200,
                      easing: "ease-in-out",
                    }),
                  ),
              )
              .child(
                div()
                  .text_size(12)
                  .font_weight(600)
                  .text_color(t.foreground)
                  .child("Live Activity"),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .when(overflowActive > 0, (el) =>
                el.child(
                  div()
                    .id("stage-overflow-badge")
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(hexAlpha(headerAccent, 0.2))
                    .text_size(9.5)
                    .font_weight(600)
                    .text_color(headerAccent)
                    .child(`+${overflowActive} active`),
                ),
              )
              .child(
                div()
                  .text_size(10.5)
                  .font_weight(500)
                  .text_color(headerAccent)
                  .child(summaryText),
              ),
          ),
      )
      .child(
        shownLanes.length === 0
          ? h_flex()
              .id("live-routing-stage")
              .w_full()
              .flex_none()
              .h(36)
              .px(10)
              .items_center()
              .justify_between()
              .rounded(8)
              .border(1)
              .border_color(t.border)
              .bg(t.raised)
              .child(
                h_flex()
                  .items_center()
                  .gap(6)
                  .when(this.magpieDetected, (el) =>
                    el.child(svg("mods/usage-meter/magpie.svg").size(12).flex_none().text_color(t.dim)),
                  )
                  .when(!this.magpieDetected, (el) =>
                    el.child(svg("icons/agent.svg").size(12).flex_none().text_color(t.dim)),
                  )
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .child("Quiet · No active agent sessions"),
                  ),
              )
              .child(
                div()
                  .text_size(10)
                  .text_color(t.dim)
                  .child(this.magpieDetected ? "Magpie · Direct" : "Agents · Direct"),
              )
          : v_flex()
              .id("live-routing-stage")
              .w_full()
              .flex_none()
              .px(7)
              .py(7)
              .gap(5)
              .rounded(9)
              .border(1)
              .border_color(isLive ? hexAlpha(headerAccent, 0.48) : t.border)
              .bg(t.raised)
              .children(
                shownLanes.map((lane, i) => this.renderStageLane(lane, i, now, zoom, t)),
              ),
      );
  }
}

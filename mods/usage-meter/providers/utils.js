import * as herdr from "herdr";
import { Buffer } from "buffer";
import { safeActions } from "./actions.js";

export const isChecking = () => typeof herdr.checking === "function" && herdr.checking();

export function resolveAppHome() {
  if (typeof herdr.appHome === "function" && herdr.appHome()) {
    return herdr.appHome();
  }
  return `${herdr.home()}/.config/herdr-app`;
}

export function resolveDataDir() {
  return `${resolveAppHome()}/data/usage-meter`;
}

export function expandPathVars(input) {
  if (typeof input !== "string") return "";
  const home = herdr.home();
  const appHome = resolveAppHome();
  const dataDir = resolveDataDir();
  let s = input
    .replace(/\$\{DATA_DIR\}/g, dataDir)
    .replace(/\$\{HERDR_APP_HOME\}/g, appHome)
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME\b/g, home);
  if (s === "~") return home;
  if (s.startsWith("~/")) return `${home}${s.slice(1)}`;
  return s;
}

// The last `maxBytes` of a local text file, whole lines only; null if unreadable.
// readTextFile refuses files over 1 MiB, and agents' session logs often are.
export async function readTail(path, maxBytes = 1_048_576) {
  try {
    const r = await herdr.exec("/usr/bin/tail", ["-c", String(maxBytes), path], { timeout: 4_000 });
    // No tail (Windows): the whole file, when it's under readTextFile's 1 MiB.
    if (r.code !== 0 || typeof r.stdout !== "string") return await herdr.readTextFile(path).catch(() => null);
    const out = r.stdout;
    // Cut short: the first line is a piece of one.
    return Buffer.from(out, "utf8").length >= maxBytes ? out.slice(out.indexOf("\n") + 1) : out;
  } catch (_) {
    return await herdr.readTextFile(path).catch(() => null);
  }
}

export function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    const objStart = raw.indexOf("{");
    const objEnd = raw.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      try {
        return JSON.parse(raw.slice(objStart, objEnd + 1));
      } catch (_) {}
    }
    const arrStart = raw.indexOf("[");
    const arrEnd = raw.lastIndexOf("]");
    if (arrStart >= 0 && arrEnd > arrStart) {
      try {
        return JSON.parse(raw.slice(arrStart, arrEnd + 1));
      } catch (_) {}
    }
    return fallback;
  }
}

export function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatUsd(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "0.00";
  if (Math.abs(n) >= 100 && Math.abs(n - Math.round(n)) < 0.005) {
    return String(Math.round(n));
  }
  return n.toFixed(2);
}

export function formatCompactTokens(val) {
  const n = Math.max(0, Number(val) || 0);
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatRelativeAge(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ago`;
  if (sec >= 86_400) return `${Math.floor(sec / 86_400)}d ago`;
  return formatClock(ms);
}

export function formatReset(resetsAt) {
  if (!resetsAt) return "";
  const target = typeof resetsAt === "number" ? resetsAt : Date.parse(String(resetsAt));
  if (!Number.isFinite(target)) return "";
  const diff = target - Date.now();
  const d = new Date(target);
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (diff <= 0) return `Resetting · ${clock}`;
  const totalMin = Math.max(1, Math.round(diff / 60_000));
  if (totalMin < 60) return `${totalMin}m · ${clock}`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours}h ${remMin}m · ${clock}` : `${totalHours}h · ${clock}`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  const dateClock = `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${clock}`;
  return remHours > 0 ? `${days}d ${remHours}h · ${dateClock}` : `${days}d · ${dateClock}`;
}

export function getByDotPath(obj, dotPath) {
  if (!obj || typeof dotPath !== "string" || !dotPath.trim()) return undefined;
  const parts = dotPath.trim().split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

export async function fetchJsonWithTimeout(url, options = {}, sleepFn = null, timeoutMs = 5500) {
  const doFetch = async () => {
    const resp = await fetch(url, options);
    const text = await resp.text();
    return {
      ok: resp.ok,
      status: resp.status,
      data: safeJsonParse(text, null),
      text,
    };
  };

  if (typeof sleepFn === "function" && timeoutMs > 0) {
    const timeoutSentinel = Symbol("timeout");
    const winner = await Promise.race([
      doFetch(),
      sleepFn(timeoutMs).then(() => timeoutSentinel),
    ]);
    if (winner === timeoutSentinel) {
      return { ok: false, status: 408, data: null, text: "", timedOut: true };
    }
    return winner;
  }
  return doFetch();
}

export function resolveIconDescriptor(iconInput, defaultPath = "mods/usage-meter/providers/relay.svg") {
  if (iconInput && typeof iconInput === "object" && typeof iconInput.path === "string") {
    return {
      kind: iconInput.kind === "image" ? "image" : "svg",
      path: iconInput.path,
    };
  }
  if (typeof iconInput === "string" && iconInput.trim()) {
    const p = iconInput.trim();
    const isMultiColor =
      /\/(antigravity|claude|codex|kimi|kiro|amp|crush|pig)\.svg$/i.test(p) ||
      /\.(png|jpg|jpeg|webp)$/i.test(p);
    return {
      kind: isMultiColor ? "image" : "svg",
      path: p,
    };
  }
  return { kind: "svg", path: defaultPath };
}

export function normalizeCard(rawCard, fallbackProviderId = "custom", defaultLiveMatch = null) {
  if (!rawCard || typeof rawCard !== "object") return null;
  const title = String(rawCard.title ?? rawCard.user ?? "Account").trim() || "Account";
  const badge = String(rawCard.badge ?? rawCard.plan ?? "Active").trim() || "Active";
  const readAt = typeof rawCard.readAt === "string" ? rawCard.readAt : new Date().toISOString();

  const rawRows = Array.isArray(rawCard.rows)
    ? rawCard.rows
    : Array.isArray(rawCard.windows)
      ? rawCard.windows
      : [];

  const rows = rawRows
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const label = String(r.label ?? r.name ?? "Quota")
        .trim()
        .replace(/\b5 hours\b/i, "5h")
        .replace(/\b7 days\b/i, "7d");
      const rightText = String(r.rightText ?? r.rightDetail ?? r.display ?? "").trim();
      let pct = null;
      if (r.pct !== null && r.pct !== undefined && Number.isFinite(Number(r.pct))) {
        pct = Math.max(0, Math.min(100, Number(r.pct)));
      } else if (r.remaining !== null && r.remaining !== undefined && Number.isFinite(Number(r.remaining))) {
        pct = Math.max(0, Math.min(100, Number(r.remaining)));
      } else if (r.used !== null && r.used !== undefined && Number.isFinite(Number(r.used))) {
        pct = Math.max(0, Math.min(100, 100 - Number(r.used)));
      }
      const resetsAt = typeof r.resetsAt === "string" ? r.resetsAt : undefined;
      const subText = typeof r.subText === "string" ? r.subText.trim() : "";
      return {
        label,
        rightText,
        pct,
        resetsAt,
        subText,
      };
    });

  const rawPills = Array.isArray(rawCard.pills)
    ? rawCard.pills
    : Array.isArray(rawCard.channels)
      ? rawCard.channels
      : [];

  const pills = rawPills
    .filter((p) => p && typeof p === "object")
    .map((p, idx) => ({
      id: String(p.id || p.label || `pill-${idx}`).trim(),
      label: String(p.label || p.name || p.id || "Key").trim(),
      subText:
        typeof p.subText === "string" && p.subText.trim()
          ? p.subText.trim()
          : typeof p.capLabel === "string" && p.capLabel.trim()
            ? p.capLabel.trim()
            : null,
      liveMatch: p.liveMatch || p.id || null,
    }));

  return {
    provider: fallbackProviderId,
    title,
    badge,
    readAt,
    accountUser: typeof rawCard.accountUser === "string" ? rawCard.accountUser : null,
    liveMatch: rawCard.liveMatch || defaultLiveMatch || fallbackProviderId,
    pillsLabel: String(rawCard.pillsLabel || "Channels").trim(),
    rows,
    pills,
  };
}

export function normalizeGroupPayload(raw, spec = {}) {
  const id = String(spec.id || raw?.id || "custom").trim();
  if (!raw || typeof raw !== "object") {
    return {
      id,
      available: false,
      title: String(spec.title || id),
      subtitle: "",
      icon: resolveIconDescriptor(spec.icon),
      order: Number.isFinite(Number(spec.order)) ? Number(spec.order) : 25,
      liveMatch: spec.liveMatch || id,
      fetchedAt: Date.now(),
      error: null,
      cards: [],
    };
  }

  const available = raw.available !== undefined ? Boolean(raw.available) : true;
  const liveMatch = raw.liveMatch || spec.liveMatch || id;
  const rawCards = Array.isArray(raw.cards) ? raw.cards : [];
  const cards = rawCards
    .map((c) => normalizeCard(c, id, liveMatch))
    .filter(Boolean);

  return {
    id,
    available,
    isCustom: Boolean(spec.isCustom),
    title: String(raw.title || spec.title || id).trim(),
    subtitle: String(raw.subtitle ?? spec.subtitle ?? "").trim(),
    badge: String(raw.badge ?? spec.badge ?? "").trim(),
    icon: resolveIconDescriptor(raw.icon || spec.icon),
    order: Number.isFinite(Number(spec.order))
      ? Number(spec.order)
      : Number.isFinite(Number(raw.order))
        ? Number(raw.order)
        : 25,
    liveMatch,
    fetchedAt: Date.now(),
    error: typeof raw.error === "string" && raw.error.trim() ? raw.error.trim() : null,
    skipped: Boolean(raw.skipped),
    cliFailed: Boolean(raw.cliFailed),
    needsFollowup: Boolean(raw.needsFollowup),
    viaMagpie: Boolean(raw.viaMagpie),
    collapsibleActionsLabel:
      typeof raw.collapsibleActionsLabel === "string" ? raw.collapsibleActionsLabel : null,
    setupRequired: Boolean(raw.setupRequired),
    setupExpired: Boolean(raw.setupExpired),
    setupMessage: typeof raw.setupMessage === "string" ? raw.setupMessage : null,
    setupPills: Array.isArray(raw.setupPills) ? raw.setupPills : [],
    // Programs to run come only from custom-providers.json (actions.js).
    actions: safeActions(raw.actions, spec.actions),
    cards,
  };
}

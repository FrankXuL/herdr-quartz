import * as fs from "fs/promises";
import * as herdr from "herdr";
import { isChecking, safeJsonParse, normalizeGroupPayload } from "./utils.js";
import { fetchMagpieProviderCards } from "./magpie.js";

const AGY_USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"];
const ONLINE_CHECK_URL = "https://www.gstatic.com/generate_204";
const ONLINE_CHECK_TIMEOUT_MS = 2_500;

function windowRank(w) {
  const name = String(w?.label ?? "");
  const poolOrder = /claude/i.test(name) ? 0 : /gemini/i.test(name) ? 1 : 2;
  const spanOrder = /5\s*h/i.test(name) ? 0 : /7\s*d/i.test(name) ? 1 : 2;
  return poolOrder * 10 + spanOrder;
}

export function formatAntigravityPlanBadge(plan, rows = []) {
  const raw = String(plan ?? "").trim();
  if (/ultra/i.test(raw)) return "AI Ultra";
  if (/pro\b/i.test(raw)) return "AI Pro";
  if (/starter/i.test(raw)) return "Starter";
  if (raw) return raw;
  const has5h = Array.isArray(rows) && rows.some((r) => /\b5h\b/i.test(String(r?.label || "")));
  return has5h ? "AI Pro" : "Subscription";
}

function planRank(badge) {
  const s = String(badge ?? "").toLowerCase();
  if (s.includes("ultra")) return 0;
  if (s.includes("pro")) return 1;
  if (s.includes("starter")) return 2;
  return 3;
}

function extractRemainingPct(w) {
  if (!w || typeof w !== "object") return null;
  if (w.remaining !== null && w.remaining !== undefined && Number.isFinite(Number(w.remaining))) {
    return Math.max(0, Math.min(100, Number(w.remaining)));
  }
  if (w.used !== null && w.used !== undefined && Number.isFinite(Number(w.used))) {
    return Math.max(0, Math.min(100, 100 - Number(w.used)));
  }
  return null;
}

export function selectMagpieAntigravityRows(rawWindows) {
  const valid = Array.isArray(rawWindows)
    ? rawWindows.filter((w) => w && typeof w === "object")
    : [];
  if (valid.length === 0) return [];

  // Pass 1: Aggregate pool summary windows (`5h` / `7d`) with lowest remaining percentage per slot.
  const summaryMap = new Map();
  for (const w of valid) {
    const pool = String(w.pool ?? "").trim();
    if (!pool) continue;
    const name = String(w.name ?? "").trim();
    const hasFamily = Boolean(String(w.family ?? "").trim());
    if (hasFamily && !/^(5\s*h|five\s*hour|7\s*d|weekly|week)/i.test(name)) continue;
    if (!/5\s*h|five\s*hour|7\s*d|weekly|week/i.test(name)) continue;

    const pct = extractRemainingPct(w);
    if (pct === null) continue;

    const poolLabel = /claude/i.test(pool)
      ? "Claude & GPT"
      : /gemini/i.test(pool)
        ? "Gemini"
        : pool;
    const spanLabel = /5\s*h|five\s*hour/i.test(name)
      ? "5h"
      : /7\s*d|week/i.test(name)
        ? "7d"
        : name;
    const label = `${poolLabel} · ${spanLabel}`;
    const resetsAt = typeof w.resetsAt === "string" ? w.resetsAt : undefined;
    const prev = summaryMap.get(label);
    if (!prev || pct < prev.pct) {
      summaryMap.set(label, { label, pct, resetsAt });
    }
  }

  if (summaryMap.size > 0) {
    return [...summaryMap.values()].sort((a, b) => windowRank(a) - windowRank(b));
  }

  // Pass 2: Fallback when only per-model windows exist.
  const grouped = new Map();
  for (const w of valid) {
    const pct = extractRemainingPct(w);
    if (pct === null) continue;
    const key = String(w.pool || w.family || w.name || "Models").trim();
    const label = /claude/i.test(key) ? "Claude & GPT" : /gemini/i.test(key) ? "Gemini" : key;
    const resetsAt = typeof w.resetsAt === "string" ? w.resetsAt : undefined;
    const prev = grouped.get(label);
    if (!prev) {
      grouped.set(label, { label, pct, resetsAt });
    } else {
      if (pct < prev.pct) prev.pct = pct;
      if (resetsAt && (!prev.resetsAt || Date.parse(resetsAt) < Date.parse(prev.resetsAt))) {
        prev.resetsAt = resetsAt;
      }
    }
  }
  return [...grouped.values()].sort((a, b) => windowRank(a) - windowRank(b));
}

export function mapMagpieAntigravityCards(rawCards) {
  if (!Array.isArray(rawCards)) return [];
  const mapped = [];
  for (const c of rawCards) {
    if (!c || typeof c !== "object") continue;
    const rows = selectMagpieAntigravityRows(c.windows);
    if (rows.length === 0) continue;
    const user = String(c.user || "").trim();
    mapped.push({
      title: user || "Antigravity",
      badge: formatAntigravityPlanBadge(c.plan, rows),
      accountUser: user || null,
      readAt: typeof c.readAt === "string" ? c.readAt : new Date().toISOString(),
      liveMatch: "antigravity",
      rows,
    });
  }
  return mapped.sort(
    (a, b) => planRank(a.badge) - planRank(b.badge) || a.title.localeCompare(b.title),
  );
}

async function checkGoogleOAuthOnline(sleepFn = null) {
  const probe = async () => {
    try {
      const resp = await fetch(ONLINE_CHECK_URL, { method: "HEAD" });
      const st = Number(resp?.status) || 0;
      return st >= 200 && st < 500;
    } catch (_) {
      return false;
    }
  };
  if (typeof sleepFn === "function") {
    try {
      return await Promise.race([
        probe(),
        sleepFn(ONLINE_CHECK_TIMEOUT_MS).then(() => false),
      ]);
    } catch (_) {
      return false;
    }
  }
  return probe();
}

async function resolveAgyCommand() {
  const home = herdr.home();
  const fileCandidates = [
    `${home}/.local/bin/agy`,
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  const bins = [];
  for (const p of fileCandidates) {
    try {
      if (await fs.exists(p)) bins.push(p);
    } catch (_) {}
  }
  bins.push("agy");
  return bins;
}

export async function fetchAntigravityProvider({
  force = false,
  sleepFn = null,
  allowCliFallback = true,
} = {}) {
  const baseSpec = {
    id: "antigravity",
    title: "Antigravity",
    icon: { kind: "image", path: "icons/antigravity.svg" },
    order: 10,
    liveMatch: "antigravity",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  // 1. Prefer local Magpie gateway cards (zero agy CLI spawn, zero offline OAuth browser loops).
  let magpie = await fetchMagpieProviderCards("antigravity", { force, sleepFn });
  let magpieCards = magpie?.rawCards?.length ? mapMagpieAntigravityCards(magpie.rawCards) : [];
  if (magpieCards.length === 0) {
    magpie = await fetchMagpieProviderCards("agy-cli", { force, sleepFn });
    magpieCards = magpie?.rawCards?.length ? mapMagpieAntigravityCards(magpie.rawCards) : [];
  }
  if (magpieCards.length > 0) {
    return normalizeGroupPayload(
      {
        available: true,
        subtitle: "Magpie",
        viaMagpie: true,
        needsFollowup: Boolean(magpie.needsFollowup),
        cards: magpieCards,
      },
      baseSpec,
    );
  }

  // 2. Skip unattended CLI fallback during background polling or backoff.
  if (!allowCliFallback) {
    return normalizeGroupPayload({ available: false, skipped: true }, baseSpec);
  }

  // 3. Verify internet/DNS reachability before spawning `agy -p /usage` so offline token refresh
  // failure cannot cause `agy` printmode to launch browser OAuth login tabs.
  const online = await checkGoogleOAuthOnline(sleepFn);
  if (!online) {
    return normalizeGroupPayload(
      {
        available: true,
        cliFailed: true,
        subtitle: "agy CLI",
        error: "Offline · skipped agy CLI check",
        cards: [],
      },
      baseSpec,
    );
  }

  const candidates = await resolveAgyCommand();
  let stdout = "";
  let foundBinary = false;
  let lastErr = null;

  for (const bin of candidates) {
    try {
      const res = await herdr.exec(bin, AGY_USAGE_ARGS, { timeout: 20_000 });
      const errStr = String(res.stderr ?? "").trim();
      const outStr = String(res.stdout ?? "").trim();
      if (res.code === 0 && outStr) {
        stdout = res.stdout;
        foundBinary = true;
        break;
      }
      if (res.code === 127 || /not found|no such file|enoent/i.test(errStr)) {
        continue;
      }
      foundBinary = true;
      lastErr = errStr || outStr || `agy exited with code ${res.code}`;
      break;
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (/not found|no such file|enoent/i.test(msg)) {
        continue;
      }
      foundBinary = true;
      lastErr = msg;
      break;
    }
  }

  if (!foundBinary && !stdout) {
    return normalizeGroupPayload({ available: false }, baseSpec);
  }

  const authErrRe =
    /not\s+logged\s+in|unauthenticated|login\s+required|sign\s+in|authentication\s+required|accounts\.google\.com\/o\/oauth2/i;

  if (!stdout) {
    if (authErrRe.test(String(lastErr || ""))) {
      return normalizeGroupPayload({ available: false, cliFailed: true }, baseSpec);
    }
    return normalizeGroupPayload(
      {
        available: true,
        cliFailed: true,
        subtitle: "agy CLI",
        error: lastErr || "agy /usage failed",
        cards: [],
      },
      baseSpec,
    );
  }

  if (authErrRe.test(stdout) && !stdout.trim().startsWith("{")) {
    return normalizeGroupPayload({ available: false, cliFailed: true }, baseSpec);
  }

  const parsed = safeJsonParse(stdout, null);
  if (!parsed || typeof parsed !== "object") {
    return normalizeGroupPayload(
      {
        available: true,
        cliFailed: true,
        subtitle: "agy CLI",
        error: "Invalid JSON from agy /usage",
        cards: [],
      },
      baseSpec,
    );
  }

  if (parsed.status && parsed.status !== "SUCCESS") {
    const errText = String(parsed.error || parsed.response || `status: ${parsed.status}`);
    if (authErrRe.test(errText)) {
      return normalizeGroupPayload({ available: false, cliFailed: true }, baseSpec);
    }
    return normalizeGroupPayload(
      {
        available: true,
        cliFailed: true,
        subtitle: "agy CLI",
        error: errText,
        cards: [],
      },
      baseSpec,
    );
  }

  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    return normalizeGroupPayload({ available: false }, baseSpec);
  }

  const rows = [];
  const descriptions = [];
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const rawGroupName = String(group.name ?? "").trim();
    if (group.description) descriptions.push(String(group.description));
    const poolLabel = /claude/i.test(rawGroupName)
      ? "Claude & GPT"
      : /gemini/i.test(rawGroupName)
        ? "Gemini"
        : rawGroupName || "Models";

    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const b of buckets) {
      if (!b || typeof b !== "object") continue;
      const rawWin = String(b.window ?? "").trim();
      const rawName = String(b.name ?? "").trim();
      const spanLabel =
        rawWin === "5h" || /five\s*hour|\b5\s*h\b/i.test(rawName)
          ? "5h"
          : rawWin === "weekly" || /weekly|\b7\s*d\b/i.test(rawName)
            ? "7d"
            : rawWin || rawName || "limit";
      const frac = Number(b.remaining_fraction);
      const remaining = Number.isFinite(frac) ? Math.max(0, Math.min(100, frac * 100)) : 0;
      rows.push({
        label: `${poolLabel} · ${spanLabel}`,
        pct: remaining,
        resetsAt: typeof b.reset_time === "string" ? b.reset_time : undefined,
      });
    }
  }

  if (rows.length === 0) {
    return normalizeGroupPayload({ available: false }, baseSpec);
  }
  rows.sort((a, b) => windowRank(a) - windowRank(b));

  const has5h = rows.some((r) => /\b5h\b/i.test(r.label));
  const allDesc = descriptions.join(" ");
  const badge =
    has5h && /Carbon|Opus\s*5\.5/i.test(allDesc)
      ? "AI Ultra"
      : has5h
        ? "AI Pro"
        : "Subscription";

  return normalizeGroupPayload(
    {
      available: true,
      subtitle: "agy CLI",
      cards: [
        {
          title: "Antigravity (agy CLI)",
          badge,
          readAt: new Date().toISOString(),
          liveMatch: "antigravity",
          rows,
        },
      ],
    },
    baseSpec,
  );
}

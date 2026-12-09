import * as fs from "fs/promises";
import * as herdr from "herdr";
import {
  isChecking,
  safeJsonParse,
  fetchJsonWithTimeout,
  normalizeGroupPayload,
} from "./utils.js";
import { fetchMagpieProviderCards } from "./magpie.js";

const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const TOKEN_EXPIRY_SKEW_MS = 60_000;

function mapMagpieGrokCards(rawCards) {
  const sorted = rawCards.slice().sort((a, b) =>
    String(a?.user ?? "").localeCompare(String(b?.user ?? "")),
  );
  return sorted.map((c) => {
    const user = String(c?.user || "").trim();
    return {
      title: user || "SuperGrok",
      badge: String(c?.plan || "SuperGrok").trim() || "SuperGrok",
      accountUser: user || null,
      readAt: typeof c?.readAt === "string" ? c.readAt : new Date().toISOString(),
      liveMatch: "grok",
      windows: Array.isArray(c?.windows) ? c.windows : [],
    };
  });
}

async function readLocalGrokCredential(now = Date.now()) {
  const authPath = `${herdr.home()}/.grok/auth.json`;
  try {
    if (!(await fs.exists(authPath))) return null;
    const raw = await herdr.readTextFile(authPath);
    const parsed = safeJsonParse(raw, null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

    for (const k of Object.keys(parsed).sort()) {
      const c = parsed[k];
      if (!c || typeof c !== "object") continue;
      const key = typeof c.key === "string" ? c.key.trim() : "";
      if (!key) continue;

      if (c.expires_at) {
        const expMs = Date.parse(String(c.expires_at));
        if (Number.isFinite(expMs) && expMs + TOKEN_EXPIRY_SKEW_MS <= now) continue;
      }

      const email = typeof c.email === "string" ? c.email.trim() : "";
      return { key, email };
    }
  } catch (_) {}
  return null;
}

function mapPeriodLabel(rawPeriodType) {
  const norm = String(rawPeriodType ?? "")
    .replace(/^USAGE_PERIOD_TYPE_/, "")
    .trim()
    .toUpperCase();
  if (norm === "DAILY") return "1d";
  if (norm === "WEEKLY") return "7d";
  if (norm === "MONTHLY") return "30d";
  return "Allowance";
}

async function fetchLocalGrokBilling(cred, sleepFn, now = Date.now()) {
  if (!cred?.key) return null;
  try {
    const resp = await fetchJsonWithTimeout(
      GROK_BILLING_URL,
      {
        headers: {
          Authorization: `Bearer ${cred.key}`,
          Accept: "application/json",
        },
      },
      sleepFn,
      5_500,
    );
    if (!resp.ok || !resp.data || typeof resp.data !== "object") return null;

    const cfg = resp.data.config;
    if (!cfg || typeof cfg !== "object") return null;

    const hasSignal =
      Boolean(cfg.currentPeriod) ||
      Boolean(cfg.billingPeriodEnd) ||
      Number.isFinite(Number(cfg.creditUsagePercent));
    if (!hasSignal) return null;

    const periodLabel = mapPeriodLabel(cfg.currentPeriod?.type);
    const endRaw = cfg.currentPeriod?.end ?? cfg.billingPeriodEnd;
    const resetsAt =
      typeof endRaw === "string" && Number.isFinite(Date.parse(endRaw)) ? endRaw : undefined;
    const usedPct = Number.isFinite(Number(cfg.creditUsagePercent))
      ? Number(cfg.creditUsagePercent)
      : 0;

    const rows = [
      {
        label: periodLabel,
        pct: Math.max(0, Math.min(100, 100 - usedPct)),
        resetsAt,
      },
    ];

    const onDemandCap = Number(cfg.onDemandCap?.val);
    if (Number.isFinite(onDemandCap) && onDemandCap > 0) {
      const onDemandUsed = Number(cfg.onDemandUsed?.val) || 0;
      const onDemandPct = Math.max(0, Math.min(100, 100 - (100 * onDemandUsed) / onDemandCap));
      rows.push({
        label: "On-demand",
        pct: onDemandPct,
        resetsAt,
      });
    }

    return {
      available: true,
      subtitle: "grok CLI",
      viaMagpie: false,
      cards: [
        {
          title: cred.email || "SuperGrok",
          badge: periodLabel === "7d" ? "SuperGrok" : "Grok CLI",
          accountUser: cred.email || null,
          readAt: new Date(now).toISOString(),
          liveMatch: "grok",
          rows,
        },
      ],
    };
  } catch (_) {
    return null;
  }
}

export async function fetchGrokProvider({ force = false, sleepFn = null } = {}) {
  const baseSpec = {
    id: "grok",
    title: "SuperGrok",
    icon: { kind: "svg", path: "icons/grok.svg" },
    order: 60,
    liveMatch: "grok",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  const magpieRes = await fetchMagpieProviderCards("grok", { force, sleepFn });
  if (magpieRes && Array.isArray(magpieRes.rawCards) && magpieRes.rawCards.length > 0) {
    const mappedCards = mapMagpieGrokCards(magpieRes.rawCards);
    const countLabel = `${mappedCards.length} ${mappedCards.length === 1 ? "acct" : "accts"}`;
    return normalizeGroupPayload(
      {
        available: true,
        subtitle: countLabel,
        needsFollowup: Boolean(magpieRes.needsFollowup),
        viaMagpie: true,
        cards: mappedCards,
      },
      baseSpec,
    );
  }

  const now = Date.now();
  const cred = await readLocalGrokCredential(now);
  if (cred) {
    const localPayload = await fetchLocalGrokBilling(cred, sleepFn, now);
    if (localPayload) {
      return normalizeGroupPayload(localPayload, baseSpec);
    }
  }

  return normalizeGroupPayload({ available: false }, baseSpec);
}

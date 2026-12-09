import * as fs from "fs/promises";
import * as herdr from "herdr";
import {
  isChecking,
  safeJsonParse,
  formatUsd,
  fetchJsonWithTimeout,
  normalizeGroupPayload,
  readTail,
} from "./utils.js";

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const SESSION_FALLBACK_MAX_AGE_MS = 7 * 86_400_000;
const SESSION_RESET_GRACE_MS = 24 * 3_600_000;
const ROLLOUT_DIR_MAX_AGE_MS = 14 * 86_400_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64UrlToUtf8(input) {
  if (typeof input !== "string" || !input) return "";
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
  if (!b64) return "";

  const bytes = [];
  for (let i = 0; i < b64.length; i += 4) {
    const c1 = BASE64_ALPHABET.indexOf(b64[i]);
    const c2 = i + 1 < b64.length ? BASE64_ALPHABET.indexOf(b64[i + 1]) : -1;
    const c3 = i + 2 < b64.length ? BASE64_ALPHABET.indexOf(b64[i + 2]) : -1;
    const c4 = i + 3 < b64.length ? BASE64_ALPHABET.indexOf(b64[i + 3]) : -1;
    if (c1 < 0 || c2 < 0) break;
    bytes.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) {
      bytes.push(((c2 & 0x0f) << 4) | (c3 >> 2));
      if (c4 >= 0) {
        bytes.push(((c3 & 0x03) << 6) | c4);
      }
    }
  }

  const u8 = new Uint8Array(bytes);
  if (typeof TextDecoder === "function") {
    try {
      return new TextDecoder("utf-8").decode(u8);
    } catch (_) {}
  }

  let out = "";
  for (let i = 0; i < u8.length; ) {
    const b0 = u8[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < u8.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (u8[i + 1] & 0x3f));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < u8.length) {
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((u8[i + 1] & 0x3f) << 6) | (u8[i + 2] & 0x3f),
      );
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < u8.length) {
      const cp =
        ((b0 & 0x07) << 18) |
        ((u8[i + 1] & 0x3f) << 12) |
        ((u8[i + 2] & 0x3f) << 6) |
        (u8[i + 3] & 0x3f);
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
      i += 4;
    } else {
      out += "\ufffd";
      i += 1;
    }
  }
  return out;
}

function decodeJwtPayload(token) {
  if (typeof token !== "string" || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  const jsonText = decodeBase64UrlToUtf8(parts[1]);
  const parsed = safeJsonParse(jsonText, null);
  return parsed && typeof parsed === "object" ? parsed : null;
}

function parseEpochOrIsoMs(val) {
  if (val === null || val === undefined || val === "") return NaN;
  if (typeof val === "number" || (typeof val === "string" && /^\d+(\.\d+)?$/.test(val.trim()))) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return NaN;
    return num < 1e12 ? num * 1000 : num;
  }
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : NaN;
}

function inspectCodexAuth(authObj, now = Date.now()) {
  const hasAuthObj = Boolean(authObj && typeof authObj === "object");
  const accessToken = String(authObj?.tokens?.access_token || "").trim();
  const idToken = String(authObj?.tokens?.id_token || "").trim();
  const authMode = String(authObj?.auth_mode || "").trim().toLowerCase();
  const hasApiKey = Boolean(String(authObj?.OPENAI_API_KEY || "").trim());

  const accessClaims = decodeJwtPayload(accessToken);
  const idClaims = decodeJwtPayload(idToken);
  const accessAuth = accessClaims?.["https://api.openai.com/auth"];
  const idAuth = idClaims?.["https://api.openai.com/auth"];

  const planType = String(accessAuth?.chatgpt_plan_type || idAuth?.chatgpt_plan_type || "")
    .trim()
    .toLowerCase();
  const subUntilMs = parseEpochOrIsoMs(
    accessAuth?.chatgpt_subscription_active_until || idAuth?.chatgpt_subscription_active_until,
  );
  const accessExpMs = parseEpochOrIsoMs(accessClaims?.exp);

  return {
    hasAuthObj,
    accessToken,
    authMode,
    planType,
    isExplicitFree: planType === "free",
    isSubscriptionExpired: Number.isFinite(subUntilMs) && subUntilMs <= now,
    isAccessTokenExpired: Number.isFinite(accessExpMs) && accessExpMs + TOKEN_EXPIRY_SKEW_MS <= now,
    isApiKeyOnly: (!accessToken && hasApiKey) || authMode === "apikey",
  };
}

function formatCodexPlanBadge(rawPlan) {
  const p = String(rawPlan ?? "").trim().toLowerCase();
  if (p === "pro") return "ChatGPT Pro";
  if (p === "prolite" || p === "pro_lite") return "Pro Lite";
  if (p === "plus") return "ChatGPT Plus";
  if (p === "team") return "ChatGPT Team";
  if (p === "enterprise") return "Enterprise";
  if (p === "edu") return "ChatGPT Edu";
  if (p === "free") return "Free";
  return rawPlan ? String(rawPlan) : "Subscription";
}

function windowLabelFromSeconds(sec, fallback = "Window") {
  const s = Number(sec) || 0;
  if (s <= 0) return fallback;
  const mins = Math.round(s / 60);
  if (mins === 300) return "5h Window";
  if (mins === 10080) return "7d Window";
  if (mins === 1440) return "24h Window";
  if (mins % 1440 === 0) return `${mins / 1440}d Window`;
  if (mins >= 60) return `${Math.round(mins / 60)}h Window`;
  return `${mins}m Window`;
}

async function fetchWhamUsage(authObj, sleepFn) {
  const accessToken = String(authObj?.tokens?.access_token || "").trim();
  if (!accessToken) return { ok: false, status: 0, payload: null };
  const accountId = String(authObj?.tokens?.account_id || "").trim();

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "User-Agent": "codex-cli",
  };
  if (accountId) headers["ChatGPT-Account-Id"] = accountId;

  try {
    const resp = await fetchJsonWithTimeout(WHAM_USAGE_URL, { headers }, sleepFn, 5_500);
    if (!resp.ok || !resp.data || typeof resp.data !== "object") {
      return { ok: false, status: Number(resp?.status) || 0, payload: null };
    }

    const d = resp.data;
    const planType = String(d.plan_type ?? "").trim().toLowerCase();
    const hasPositiveCredits =
      Boolean(d.credits?.has_credits) &&
      (Boolean(d.credits?.unlimited) ||
        (Number.isFinite(Number(d.credits?.balance)) && Number(d.credits?.balance) > 0));
    if (planType === "free" && !hasPositiveCredits && d.rate_limit?.allowed !== true) {
      return { ok: true, status: resp.status, payload: null };
    }

    const rows = [];
    const pushWindow = (winObj, defaultLabel) => {
      if (!winObj || typeof winObj !== "object") return;
      const used = Number(winObj.used_percent);
      if (!Number.isFinite(used)) return;
      const label = windowLabelFromSeconds(winObj.limit_window_seconds, defaultLabel);
      const resetSec = Number(winObj.reset_at) || 0;
      rows.push({
        label,
        pct: Math.max(0, Math.min(100, 100 - used)),
        resetsAt: resetSec > 0 ? new Date(resetSec * 1000).toISOString() : undefined,
      });
    };

    pushWindow(d.rate_limit?.primary_window, "Primary Window");
    pushWindow(d.rate_limit?.secondary_window, "Secondary Window");
    pushWindow(d.code_review_rate_limit?.primary_window, "Code Review");

    if (d.credits?.has_credits) {
      if (d.credits.unlimited) {
        rows.push({ label: "Credits", rightText: "Unlimited", pct: 100 });
      } else if (d.credits.balance !== null && d.credits.balance !== undefined) {
        const bal = Number(d.credits.balance);
        if (Number.isFinite(bal)) {
          rows.push({
            label: "Credits Balance",
            rightText: `$${formatUsd(bal)}`,
            pct: bal > 0 ? 100 : 0,
          });
        }
      }
    }

    if (rows.length === 0) {
      return { ok: true, status: resp.status, payload: null };
    }

    return {
      ok: true,
      status: resp.status,
      payload: {
        subtitle: "OAuth",
        cards: [
          {
            title: "OpenAI Codex",
            badge: formatCodexPlanBadge(d.plan_type),
            readAt: new Date().toISOString(),
            liveMatch: "codex",
            rows,
          },
        ],
      },
    };
  } catch (_) {
    return { ok: false, status: 0, payload: null };
  }
}

async function listSortedDesc(dirPath) {
  try {
    const names = await fs.readdir(dirPath);
    return names.slice().sort((a, b) => b.localeCompare(a));
  } catch (_) {
    return [];
  }
}

async function findRecentCodexRollouts(sessionsRoot, maxCount = 3, now = Date.now()) {
  const found = [];
  const years = (await listSortedDesc(sessionsRoot)).filter((y) => /^\d{4}$/.test(y));
  for (const y of years.slice(0, 2)) {
    const months = (await listSortedDesc(`${sessionsRoot}/${y}`)).filter((m) => /^\d{2}$/.test(m));
    for (const m of months.slice(0, 2)) {
      const days = (await listSortedDesc(`${sessionsRoot}/${y}/${m}`)).filter((d) =>
        /^\d{2}$/.test(d),
      );
      for (const d of days.slice(0, 3)) {
        const dayEndMs = Date.UTC(Number(y), Number(m) - 1, Number(d) + 2);
        if (now - dayEndMs > ROLLOUT_DIR_MAX_AGE_MS) break;
        const files = (await listSortedDesc(`${sessionsRoot}/${y}/${m}/${d}`)).filter(
          (f) => f.endsWith(".jsonl") || f.endsWith(".jsonl.zst"),
        );
        for (const f of files) {
          found.push(`${sessionsRoot}/${y}/${m}/${d}/${f}`);
          if (found.length >= maxCount) return found;
        }
      }
    }
  }
  return found;
}

async function readRolloutText(filePath) {
  if (filePath.endsWith(".jsonl")) {
    // The newest token_count event is near the end; rollouts grow past 100 MiB.
    return readTail(filePath, 2_097_152);
  }
  const zstdBins = ["zstd", "/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "/usr/bin/zstd"];
  for (const bin of zstdBins) {
    try {
      const res = await herdr.exec(bin, ["-dc", filePath], { timeout: 4_000 });
      if (res.code === 0 && res.stdout) return res.stdout;
    } catch (_) {}
  }
  return null;
}

async function collectSessionRateLimitsFallback(sessionsRoot, now = Date.now()) {
  const rollouts = await findRecentCodexRollouts(sessionsRoot, 3, now);
  if (rollouts.length === 0) return null;

  for (const filePath of rollouts) {
    const raw = await readRolloutText(filePath);
    if (!raw) continue;
    const lines = raw.trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].includes('"token_count"')) continue;
      const evt = safeJsonParse(lines[i], null);
      const payload = evt?.payload;
      if (evt?.type !== "event_msg" || payload?.type !== "token_count") continue;
      const rl = payload.rate_limits;
      if (!rl || typeof rl !== "object") continue;

      const evtMs = typeof evt.timestamp === "string" ? Date.parse(evt.timestamp) : NaN;
      if (!Number.isFinite(evtMs) || now - evtMs > SESSION_FALLBACK_MAX_AGE_MS) continue;

      const rows = [];
      let hasActiveWindow = false;
      let latestResetMs = 0;
      let hasPositiveCredits = false;

      const pushLocalWin = (w, fallbackLabel) => {
        if (!w || typeof w !== "object") return;
        const used = Number(w.used_percent);
        if (!Number.isFinite(used)) return;
        const winSec = (Number(w.window_minutes) || 0) * 60;
        const label = windowLabelFromSeconds(winSec, fallbackLabel);
        const resetMs = (Number(w.resets_at) || 0) * 1000;
        if (resetMs > latestResetMs) latestResetMs = resetMs;
        if (resetMs > now) hasActiveWindow = true;

        if (resetMs > 0 && resetMs <= now) {
          rows.push({
            label,
            pct: 100,
            subText: "Window reset · Ready",
          });
        } else {
          rows.push({
            label,
            pct: Math.max(0, Math.min(100, 100 - used)),
            resetsAt: resetMs > 0 ? new Date(resetMs).toISOString() : undefined,
          });
        }
      };

      pushLocalWin(rl.primary, "Primary Window");
      pushLocalWin(rl.secondary, "Secondary Window");

      if (rl.credits?.has_credits && rl.credits.balance != null) {
        const bal = Number(rl.credits.balance);
        if (Number.isFinite(bal) && bal > 0) {
          hasPositiveCredits = true;
          rows.push({
            label: "Credits",
            rightText: `$${formatUsd(bal)}`,
            pct: 100,
          });
        }
      }

      const rlPlan = String(rl.plan_type ?? "").trim().toLowerCase();
      if (rlPlan === "free" && !hasPositiveCredits) continue;

      if (!hasActiveWindow && !hasPositiveCredits) {
        const refMs = latestResetMs > 0 ? Math.max(latestResetMs, evtMs) : evtMs;
        if (now - refMs > SESSION_RESET_GRACE_MS) continue;
      }

      if (rows.length > 0) {
        return {
          subtitle: "session log",
          cards: [
            {
              title: "OpenAI Codex",
              badge: formatCodexPlanBadge(rl.plan_type),
              readAt: new Date(evtMs).toISOString(),
              liveMatch: "codex",
              rows,
            },
          ],
        };
      }
    }
  }
  return null;
}

export async function fetchCodexProvider({ sleepFn = null } = {}) {
  const baseSpec = {
    id: "codex",
    title: "OpenAI Codex",
    icon: { kind: "image", path: "icons/codex.svg" },
    order: 40,
    liveMatch: "codex",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  const home = herdr.home();
  const codexDir = `${home}/.codex`;
  const authPath = `${codexDir}/auth.json`;
  const sessionsDir = `${codexDir}/sessions`;

  let hasAuth = false;
  let hasSessions = false;
  try {
    hasAuth = await fs.exists(authPath);
    hasSessions = await fs.exists(sessionsDir);
  } catch (_) {}

  if (!hasAuth && !hasSessions) {
    return normalizeGroupPayload({ available: false }, baseSpec);
  }

  const now = Date.now();
  let authObj = null;
  if (hasAuth) {
    try {
      authObj = safeJsonParse(await herdr.readTextFile(authPath), null);
    } catch (_) {}
  }

  const authInfo = inspectCodexAuth(authObj, now);
  let whamRes = null;
  if (authInfo.accessToken && !authInfo.isAccessTokenExpired) {
    whamRes = await fetchWhamUsage(authObj, sleepFn);
    if (whamRes?.payload) {
      return normalizeGroupPayload({ available: true, ...whamRes.payload }, baseSpec);
    }
  }

  const allowSessionFallback =
    hasSessions &&
    !authInfo.isExplicitFree &&
    !authInfo.isSubscriptionExpired &&
    !authInfo.isApiKeyOnly &&
    !whamRes?.ok &&
    whamRes?.status !== 401 &&
    whamRes?.status !== 403;

  if (allowSessionFallback) {
    const localSnap = await collectSessionRateLimitsFallback(sessionsDir, now);
    if (localSnap) {
      return normalizeGroupPayload({ available: true, ...localSnap }, baseSpec);
    }
  }

  return normalizeGroupPayload({ available: false }, baseSpec);
}

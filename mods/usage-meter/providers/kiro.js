import * as fs from "fs/promises";
import os from "os";
import * as herdr from "herdr";
import {
  isChecking,
  safeJsonParse,
  fetchJsonWithTimeout,
  normalizeGroupPayload,
} from "./utils.js";
import { fetchMagpieProviderCards } from "./magpie.js";

const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const PROFILE_ARN_RE =
  /^arn:aws:codewhisperer:[a-z]{2}(?:-[a-z]+)+-\d{1,2}:\d{12}:profile\/[A-Za-z0-9_-]+$/;
const CREDIT_REGIONS = ["us-east-1", "eu-central-1"];
const BUILDER_ID_START = "https://view.awsapps.com/start";
const BUILDER_ID_PROFILE =
  "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX";
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const KIRO_DB_KEYS = ["kirocli:social:token", "kirocli:odic:token", "kirocli:external-idp:token"];

function encodeSqliteUriPath(filePath) {
  return String(filePath || "")
    .replace(/%/g, "%25")
    .replace(/\?/g, "%3F")
    .replace(/#/g, "%23")
    .replace(/ /g, "%20");
}

function isTokenExpired(expiresAt, now = Date.now()) {
  if (!expiresAt) return false;
  const expMs = Date.parse(String(expiresAt));
  return Number.isFinite(expMs) && expMs + TOKEN_EXPIRY_SKEW_MS <= now;
}

function formatKiroPlanBadge(rawTitle) {
  const words = String(rawTitle ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w === "kiro" ? "Kiro" : w[0].toUpperCase() + w.slice(1)));
  return words.length > 0 ? words.join(" ") : "Kiro";
}

function formatCreditNum(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n - Math.round(n)) < 0.005) return String(Math.round(n));
  return n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function epochSecToIso(secs) {
  const n = Number(secs);
  return Number.isFinite(n) && n > 0 ? new Date(Math.trunc(n) * 1000).toISOString() : undefined;
}

function resolveRegionFromArnOrSignedIn(profileArn, signedInRegion) {
  const parts = String(profileArn || "").split(":");
  if (parts.length > 4 && CREDIT_REGIONS.includes(parts[3])) {
    return parts[3];
  }
  return String(signedInRegion || "").toLowerCase().startsWith("eu-")
    ? "eu-central-1"
    : "us-east-1";
}

function mapMagpieKiroCards(rawCards) {
  const sorted = rawCards.slice().sort((a, b) =>
    String(a?.user ?? "").localeCompare(String(b?.user ?? "")),
  );
  return sorted.map((c) => {
    const user = String(c?.user || "").trim();
    const rawWindows = Array.isArray(c?.windows) ? c.windows : [];
    const windows = rawWindows.map((w) => ({
      ...w,
      rightText: String(w?.rightText ?? w?.rightDetail ?? w?.display ?? "").trim(),
    }));
    return {
      title: user || "Kiro",
      badge: String(c?.plan || "Kiro").trim() || "Kiro",
      accountUser: user || null,
      readAt: typeof c?.readAt === "string" ? c.readAt : new Date().toISOString(),
      liveMatch: "kiro",
      windows,
    };
  });
}

async function readKiroCliAuth(now = Date.now()) {
  const home = herdr.home();
  const dbPath =
    os.platform() === "darwin"
      ? `${home}/Library/Application Support/kiro-cli/data.sqlite3`
      : `${home}/.local/share/kiro-cli/data.sqlite3`;

  try {
    if (!(await fs.exists(dbPath))) return null;
  } catch (_) {
    return null;
  }

  const uri = `file:${encodeSqliteUriPath(dbPath)}?mode=ro`;
  const sql =
    "SELECT key || char(9) || replace(replace(value, char(10), ' '), char(13), ' ') " +
    "FROM auth_kv WHERE key IN ('kirocli:social:token','kirocli:odic:token','kirocli:external-idp:token');";
  const args = ["-batch", "-noheader", "-cmd", ".timeout 1500", uri, sql];
  const bins = ["/usr/bin/sqlite3", "sqlite3", "/opt/homebrew/bin/sqlite3", "/usr/local/bin/sqlite3"];

  let stdout = "";
  for (const bin of bins) {
    try {
      const res = await herdr.exec(bin, args, { timeout: 2_500 });
      const errStr = String(res.stderr ?? "").trim();
      if (res.code === 0) {
        stdout = String(res.stdout ?? "");
        break;
      }
      if (res.code === 127 || /not found|no such file|enoent/i.test(errStr)) {
        continue;
      }
      return null;
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (/not found|no such file|enoent/i.test(msg)) continue;
      return null;
    }
  }

  if (!stdout.trim()) return null;

  const byKey = new Map();
  for (const line of stdout.split("\n")) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx <= 0) continue;
    const k = line.slice(0, tabIdx).trim();
    const v = line.slice(tabIdx + 1).trim();
    if (k && v) byKey.set(k, v);
  }

  for (const key of KIRO_DB_KEYS) {
    const raw = byKey.get(key);
    if (!raw) continue;
    const m = safeJsonParse(raw, null);
    const accessToken = String(m?.access_token || "").trim();
    if (!accessToken || isTokenExpired(m?.expires_at, now)) continue;
    return {
      source: "kiro CLI",
      accessToken,
      region: String(m?.region || "us-east-1").trim(),
      profileArn: String(m?.profile_arn || "").trim(),
      tokenType: key.includes("external-idp") ? "EXTERNAL_IDP" : "",
      isBuilderId: key.includes(":odic:") && (!m?.start_url || m.start_url === BUILDER_ID_START),
    };
  }

  return null;
}

async function readKiroIdeAuth(now = Date.now()) {
  const idePath = `${herdr.home()}/.aws/sso/cache/kiro-auth-token.json`;
  try {
    if (!(await fs.exists(idePath))) return null;
    const t = safeJsonParse(await herdr.readTextFile(idePath), null);
    const accessToken = String(t?.accessToken || "").trim();
    if (!accessToken || isTokenExpired(t?.expiresAt, now)) return null;
    return {
      source: "Kiro IDE",
      accessToken,
      region: String(t?.region || "us-east-1").trim(),
      profileArn: String(t?.profileArn || "").trim(),
      tokenType: "",
      isBuilderId: String(t?.provider || "").toLowerCase() === "builderid",
    };
  } catch (_) {
    return null;
  }
}

async function resolveProfileArn(cred, sleepFn) {
  if (PROFILE_ARN_RE.test(cred.profileArn)) {
    return cred.profileArn;
  }
  if (cred.isBuilderId) {
    return BUILDER_ID_PROFILE;
  }

  const primary = resolveRegionFromArnOrSignedIn("", cred.region);
  const probeRegions = [primary, ...CREDIT_REGIONS.filter((r) => r !== primary)];
  for (const region of probeRegions) {
    if (!AWS_REGION_RE.test(region)) continue;
    const headers = {
      Authorization: `Bearer ${cred.accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (cred.tokenType) headers.tokentype = cred.tokenType;

    try {
      const resp = await fetchJsonWithTimeout(
        `https://management.${region}.kiro.dev/List-Available-Profiles`,
        {
          method: "POST",
          headers,
          body: "{}",
        },
        sleepFn,
        3_500,
      );
      if (resp.ok && Array.isArray(resp.data?.profiles)) {
        for (const p of resp.data.profiles) {
          const arn = String(p?.arn || "").trim();
          if (PROFILE_ARN_RE.test(arn)) return arn;
        }
      } else if (resp.status === 403 && String(resp.text || "").includes("Builder ID")) {
        return BUILDER_ID_PROFILE;
      }
    } catch (_) {}
  }

  return "";
}

async function fetchLocalKiroUsage(cred, sleepFn, now = Date.now()) {
  if (!cred?.accessToken) return null;
  const profileArn = await resolveProfileArn(cred, sleepFn);
  if (!profileArn) return null;

  const apiRegion = resolveRegionFromArnOrSignedIn(profileArn, cred.region);
  if (!AWS_REGION_RE.test(apiRegion)) return null;

  const url =
    `https://management.${apiRegion}.kiro.dev/Get-Usage-Limits` +
    `?origin=KIRO_CLI&profileArn=${encodeURIComponent(profileArn)}` +
    `&resourceType=CREDIT&isEmailRequired=true`;

  const headers = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: "application/json",
  };
  if (cred.tokenType) headers.tokentype = cred.tokenType;

  try {
    const resp = await fetchJsonWithTimeout(url, { headers }, sleepFn, 5_500);
    if (!resp.ok || !resp.data || typeof resp.data !== "object") return null;

    const d = resp.data;
    const overageOn =
      String(d?.overageConfiguration?.overageStatus ?? "").toUpperCase() === "ENABLED" ||
      d?.overageConfiguration?.overageEnabled === true;
    const rows = [];

    for (const u of Array.isArray(d.usageBreakdownList) ? d.usageBreakdownList : []) {
      if (!u || typeof u !== "object") continue;

      const trial = u.freeTrialInfo;
      if (
        trial &&
        String(trial.freeTrialStatus ?? "").toUpperCase() === "ACTIVE" &&
        Number(trial.usageLimitWithPrecision) > 0
      ) {
        const tUsed = Number(trial.currentUsageWithPrecision) || 0;
        const tLimit = Number(trial.usageLimitWithPrecision);
        rows.push({
          label: "Free trial",
          rightText: `${formatCreditNum(tUsed)} / ${formatCreditNum(tLimit)}`,
          pct: Math.max(0, Math.min(100, 100 - (100 * tUsed) / tLimit)),
          resetsAt: epochSecToIso(trial.freeTrialExpiry),
        });
      }

      const rawUsed =
        typeof u.currentUsageWithPrecision === "number"
          ? u.currentUsageWithPrecision
          : Number(u.currentUsage) || 0;
      const rawLimit =
        typeof u.usageLimitWithPrecision === "number"
          ? u.usageLimitWithPrecision
          : Number(u.usageLimit) || 0;
      const cap = overageOn
        ? Number(u.overageCapWithPrecision) || Number(u.overageCap) || 0
        : 0;
      const resetsAt = epochSecToIso(u.nextDateReset ?? d.nextDateReset);
      const label = String(u.displayNamePlural || u.displayName || "Credits").trim() || "Credits";

      if (cap > 0) {
        if (rawLimit > 0) {
          const inPlan = Math.min(rawUsed, rawLimit);
          rows.push({
            label,
            rightText: `${formatCreditNum(inPlan)} / ${formatCreditNum(rawLimit)}`,
            pct: Math.max(0, Math.min(100, 100 - (100 * inPlan) / rawLimit)),
            resetsAt,
          });
        }
        const overVal =
          typeof u.currentOveragesWithPrecision === "number"
            ? u.currentOveragesWithPrecision
            : typeof u.currentOverages === "number"
              ? u.currentOverages
              : Math.max(0, rawUsed - rawLimit);
        rows.push({
          label: "Overage",
          rightText: `${formatCreditNum(overVal)} / ${formatCreditNum(cap)}`,
          pct: Math.max(0, Math.min(100, 100 - (100 * overVal) / cap)),
          resetsAt,
        });
      } else if (rawLimit > 0) {
        rows.push({
          label,
          rightText: `${formatCreditNum(rawUsed)} / ${formatCreditNum(rawLimit)}`,
          pct: Math.max(0, Math.min(100, 100 - (100 * rawUsed) / rawLimit)),
          resetsAt,
        });
      }

      for (const b of Array.isArray(u.bonuses) ? u.bonuses : []) {
        if (!b || typeof b !== "object") continue;
        const bStatus = String(b.status ?? "").toUpperCase();
        const bLimit = Number(b.usageLimit) || 0;
        const bUsed = Number(b.currentUsage) || 0;
        const bExp = Number(b.expiresAt) || 0;
        if ((bStatus !== "ACTIVE" && bStatus !== "EXHAUSTED") || bLimit <= 0) continue;
        if (bExp > 0 && bExp * 1000 <= now) continue;
        rows.push({
          label: String(b.displayName || "Bonus credits").trim(),
          rightText: `${formatCreditNum(bUsed)} / ${formatCreditNum(bLimit)}`,
          pct: Math.max(0, Math.min(100, 100 - (100 * bUsed) / bLimit)),
          resetsAt: epochSecToIso(bExp),
        });
      }
    }

    if (rows.length === 0) return null;

    const email = typeof d?.userInfo?.email === "string" ? d.userInfo.email.trim() : "";
    const badge = formatKiroPlanBadge(d?.subscriptionInfo?.subscriptionTitle);
    return {
      available: true,
      subtitle: cred.source,
      viaMagpie: false,
      cards: [
        {
          title: email || "Kiro",
          badge,
          accountUser: email || null,
          readAt: new Date(now).toISOString(),
          liveMatch: "kiro",
          rows,
        },
      ],
    };
  } catch (_) {
    return null;
  }
}

export async function fetchKiroProvider({ force = false, sleepFn = null } = {}) {
  const baseSpec = {
    id: "kiro",
    title: "Kiro",
    icon: { kind: "image", path: "icons/kiro.svg" },
    order: 55,
    liveMatch: "kiro",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  const magpieRes = await fetchMagpieProviderCards("kiro", { force, sleepFn });
  if (magpieRes && Array.isArray(magpieRes.rawCards) && magpieRes.rawCards.length > 0) {
    const mappedCards = mapMagpieKiroCards(magpieRes.rawCards);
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
  const cred = (await readKiroCliAuth(now)) || (await readKiroIdeAuth(now));
  if (cred) {
    const localPayload = await fetchLocalKiroUsage(cred, sleepFn, now);
    if (localPayload) {
      return normalizeGroupPayload(localPayload, baseSpec);
    }
  }

  return normalizeGroupPayload({ available: false }, baseSpec);
}

import * as fs from "fs/promises";
import * as herdr from "herdr";
import { isChecking, fetchJsonWithTimeout, normalizeGroupPayload, formatUsd } from "./utils.js";

const DEFAULT_API_SERVER = "https://server.self-serve.windsurf.com";
const USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const CLIENT_META = { ideName: "devin-cli", ideVersion: "1.0.0", extensionName: "devin-cli", extensionVersion: "1.0.0" };

function tomlString(raw, key) {
  const m = raw.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m"));
  return m ? m[1].trim() : "";
}

async function readDevinCredential() {
  const credPath = `${herdr.home()}/.local/share/devin/credentials.toml`;
  try {
    if (!(await fs.exists(credPath))) return null;
    const raw = await herdr.readTextFile(credPath);
    if (typeof raw !== "string") return null;
    const apiKey = tomlString(raw, "windsurf_api_key");
    if (!apiKey) return null;
    const server = tomlString(raw, "api_server_url");
    return { apiKey, server: /^https:\/\//.test(server) ? server.replace(/\/+$/, "") : DEFAULT_API_SERVER };
  } catch (_) {
    return null;
  }
}

const unixToIso = (sec) => {
  const n = Number(sec);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : undefined;
};

const pctOrNull = (v) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v));

export function mapDevinUserStatus(data, now = Date.now()) {
  const status = data?.userStatus;
  const plan = status?.planStatus;
  if (!status || !plan) return null;
  const info = plan.planInfo || data.planInfo || {};

  const rows = [];
  const daily = pctOrNull(plan.dailyQuotaRemainingPercent);
  if (daily !== null && !info.hideDailyQuota) {
    rows.push({ label: "Daily", pct: daily, resetsAt: unixToIso(plan.dailyQuotaResetAtUnix) });
  }
  const weekly = pctOrNull(plan.weeklyQuotaRemainingPercent);
  if (weekly !== null) {
    rows.push({ label: "Weekly", pct: weekly, resetsAt: unixToIso(plan.weeklyQuotaResetAtUnix) });
  }
  const monthly = Number(info.monthlyPromptCredits);
  const credits = Number(plan.availablePromptCredits);
  if (monthly > 0 && credits >= 0) {
    rows.push({
      label: "Credits",
      pct: (100 * credits) / monthly,
      rightText: `${Math.round(credits / 100)} / ${Math.round(monthly / 100)}`,
      resetsAt: typeof plan.planEnd === "string" ? plan.planEnd : undefined,
    });
  }
  const overage = Number(plan.overageBalanceMicros);
  if (Number.isFinite(overage) && overage > 0) {
    rows.push({ label: "Extra usage", pct: null, rightText: `$${formatUsd(overage / 1e6)}` });
  }
  if (!rows.length) return null;

  const email = typeof status.email === "string" ? status.email.trim() : "";
  return {
    available: true,
    subtitle: "devin CLI",
    cards: [
      {
        title: email || status.name || "Devin",
        badge: String(info.planName || "Devin").trim(),
        accountUser: email || null,
        readAt: new Date(now).toISOString(),
        liveMatch: "devin",
        rows,
      },
    ],
  };
}

export async function fetchDevinProvider({ sleepFn = null } = {}) {
  const baseSpec = {
    id: "devin",
    title: "Devin",
    icon: { kind: "svg", path: "mods/usage-meter/providers/devin.svg" },
    order: 35,
    liveMatch: "devin",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  const cred = await readDevinCredential();
  if (!cred) return normalizeGroupPayload({ available: false }, baseSpec);

  try {
    const resp = await fetchJsonWithTimeout(
      cred.server + USER_STATUS_PATH,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
        body: JSON.stringify({ metadata: { apiKey: cred.apiKey, ...CLIENT_META } }),
      },
      sleepFn,
      8_000,
    );
    if (resp.ok) {
      const payload = mapDevinUserStatus(resp.data);
      if (payload) return normalizeGroupPayload(payload, baseSpec);
    }
    if (resp.status === 401 || resp.status === 403) {
      return normalizeGroupPayload({ available: false }, baseSpec);
    }
    return normalizeGroupPayload(
      { available: true, error: resp.timedOut ? "Devin: request timed out" : `Devin: HTTP ${resp.status}`, cards: [] },
      baseSpec,
    );
  } catch (e) {
    return normalizeGroupPayload({ available: true, error: `Devin: ${e?.message || e}`, cards: [] }, baseSpec);
  }
}

import * as fs from "fs/promises";
import os from "os";
import * as herdr from "herdr";
import {
  isChecking,
  safeJsonParse,
  formatCompactTokens,
  formatUsd,
  fetchJsonWithTimeout,
  normalizeGroupPayload,
  readTail,
} from "./utils.js";

const ANTHROPIC_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

function formatClaudeBadge(oauthObj) {
  const sub = String(oauthObj?.subscriptionType || oauthObj?.rateLimitTier || "").toLowerCase();
  if (sub.includes("max")) return "Claude Max";
  if (sub.includes("pro")) return "Claude Pro";
  if (sub.includes("team")) return "Claude Team";
  if (sub.includes("enterprise")) return "Enterprise";
  return "OAuth";
}

async function readClaudeOauthCredentials() {
  const home = herdr.home();
  const credFile = `${home}/.claude/.credentials.json`;
  try {
    if (await fs.exists(credFile)) {
      const raw = await herdr.readTextFile(credFile);
      const parsed = safeJsonParse(raw, null);
      if (parsed?.claudeAiOauth?.accessToken) {
        return parsed.claudeAiOauth;
      }
    }
  } catch (_) {}

  if (os.platform() === "darwin") {
    try {
      const res = await herdr.exec(
        "/usr/bin/security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeout: 2_500 },
      );
      if (res.code === 0 && res.stdout && res.stdout.trim()) {
        const parsed = safeJsonParse(res.stdout.trim(), null);
        if (parsed?.claudeAiOauth?.accessToken) {
          return parsed.claudeAiOauth;
        }
      }
    } catch (_) {}
  }

  return null;
}

async function fetchAnthropicOauthQuota(oauth, sleepFn) {
  const token = String(oauth?.accessToken || "").trim();
  if (!token) return null;
  const expiresAt = Number(oauth?.expiresAt) || 0;
  if (expiresAt > 0 && Date.now() > expiresAt + 60_000) {
    return null;
  }

  try {
    const resp = await fetchJsonWithTimeout(
      ANTHROPIC_OAUTH_USAGE_URL,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
          "User-Agent": "claude-code/2.0",
        },
      },
      sleepFn,
      5_500,
    );
    if (!resp.ok || !resp.data || typeof resp.data !== "object") return null;

    const d = resp.data;
    const rows = [];
    const pushBucket = (label, bucket) => {
      if (!bucket || typeof bucket !== "object") return;
      const util = Number(bucket.utilization);
      if (!Number.isFinite(util)) return;
      const usedPct = Math.max(0, Math.min(100, util));
      rows.push({
        label,
        pct: Math.max(0, Math.min(100, 100 - usedPct)),
        resetsAt: typeof bucket.resets_at === "string" ? bucket.resets_at : undefined,
      });
    };

    pushBucket("5h Window", d.five_hour);
    pushBucket("7d Window", d.seven_day);
    pushBucket("Opus · 7d", d.seven_day_opus);
    pushBucket("Sonnet · 7d", d.seven_day_sonnet);

    if (d.extra_usage?.is_enabled && Number(d.extra_usage.monthly_limit) > 0) {
      const limUsd = Number(d.extra_usage.monthly_limit) / 100;
      const usedUsd = Number(d.extra_usage.used_credits || 0) / 100;
      const remUsd = Math.max(0, limUsd - usedUsd);
      const util = Number.isFinite(Number(d.extra_usage.utilization))
        ? Number(d.extra_usage.utilization)
        : limUsd > 0
          ? (usedUsd / limUsd) * 100
          : 0;
      rows.push({
        label: "Extra Usage",
        rightText: `$${formatUsd(remUsd)} / $${formatUsd(limUsd)}`,
        pct: Math.max(0, Math.min(100, 100 - util)),
      });
    }

    if (rows.length === 0) return null;

    return {
      subtitle: "OAuth",
      cards: [
        {
          title: "Claude Subscription",
          badge: formatClaudeBadge(oauth),
          readAt: new Date().toISOString(),
          liveMatch: "claude",
          rows,
        },
      ],
    };
  } catch (_) {
    return null;
  }
}

function encodeProjectDirName(projectPath) {
  return String(projectPath || "").replace(/[^a-zA-Z0-9-]/g, "-");
}

async function collectLocalClaudeActivity() {
  const home = herdr.home();
  const claudeDir = `${home}/.claude`;
  try {
    if (!(await fs.exists(claudeDir))) return null;
  } catch (_) {
    return null;
  }

  let usesCustomGateway = false;
  try {
    const settingsRaw = await herdr.readTextFile(`${claudeDir}/settings.json`);
    const settings = safeJsonParse(settingsRaw, null);
    if (settings?.env?.ANTHROPIC_BASE_URL || settings?.apiKeyHelper) {
      usesCustomGateway = true;
    }
  } catch (_) {}

  const now = Date.now();
  const win5h = now - 5 * 3_600_000;
  const win7d = now - 7 * 86_400_000;

  let prompts5h = 0;
  let prompts7d = 0;
  let totalHistory = 0;
  const recentTargets = [];
  const seenSessions = new Set();

  try {
    const histPath = `${claudeDir}/history.jsonl`;
    if (await fs.exists(histPath)) {
      // The last 200 prompts are all it reads.
      const rawHist = await readTail(histPath, 262_144);
      if (rawHist) {
        const lines = rawHist.trim().split("\n");
        totalHistory = lines.length;
        const startIdx = Math.max(0, lines.length - 200);
        for (let i = lines.length - 1; i >= startIdx; i -= 1) {
          const item = safeJsonParse(lines[i], null);
          if (!item) continue;
          const ts = Number(item.timestamp) || 0;
          if (ts >= win5h) prompts5h += 1;
          if (ts >= win7d) prompts7d += 1;
          const sid = String(item.sessionId || "").trim();
          const proj = String(item.project || "").trim();
          if (sid && proj && !seenSessions.has(sid) && recentTargets.length < 12) {
            seenSessions.add(sid);
            recentTargets.push({ sid, proj, ts });
          }
        }
      }
    }
  } catch (_) {}

  // Also check `~/.claude/stats-cache.json` if present.
  let statsCacheTokens7d = 0;
  let hasStatsCache = false;
  try {
    const scPath = `${claudeDir}/stats-cache.json`;
    if (await fs.exists(scPath)) {
      const sc = safeJsonParse(await herdr.readTextFile(scPath), null);
      if (sc && typeof sc === "object") {
        hasStatsCache = true;
        const daily = Array.isArray(sc.dailyModelTokens) ? sc.dailyModelTokens : [];
        for (const entry of daily.slice(-7)) {
          const byMod = entry?.tokensByModel && typeof entry.tokensByModel === "object"
            ? Object.values(entry.tokensByModel)
            : [];
          for (const v of byMod) statsCacheTokens7d += Number(v) || 0;
        }
      }
    }
  } catch (_) {}

  let tok5h = 0;
  let tok7d = 0;
  let cost5h = 0;
  let cost7d = 0;
  let parsedSessions = 0;

  for (const target of recentTargets) {
    const encProj = encodeProjectDirName(target.proj);
    const jsonlPath = `${claudeDir}/projects/${encProj}/${target.sid}.jsonl`;
    try {
      if (!(await fs.exists(jsonlPath))) continue;
      const content = await readTail(jsonlPath, 4_194_304);
      if (!content) continue;
      parsedSessions += 1;
      let sessCost = 0;
      let sessLastTs = target.ts || 0;
      for (const line of content.split("\n")) {
        if (!line) continue;
        if (!line.includes('"assistant"') && !line.includes('"cost-state"')) continue;
        const d = safeJsonParse(line, null);
        if (!d) continue;
        const tsMs = d.timestamp ? Date.parse(d.timestamp) : sessLastTs;
        if (Number.isFinite(tsMs) && tsMs > sessLastTs) sessLastTs = tsMs;
        if (d.type === "cost-state" && Number.isFinite(Number(d.totalCostUSD))) {
          sessCost = Math.max(sessCost, Number(d.totalCostUSD));
        } else if (d.type === "assistant" && d.message?.usage) {
          const u = d.message.usage;
          const turnTok =
            (Number(u.input_tokens) || 0) +
            (Number(u.output_tokens) || 0) +
            (Number(u.cache_read_input_tokens) || 0) +
            (Number(u.cache_creation_input_tokens) || 0);
          if (tsMs >= win5h) tok5h += turnTok;
          if (tsMs >= win7d) tok7d += turnTok;
        }
      }
      if (sessCost > 0) {
        if (sessLastTs >= win5h) cost5h += sessCost;
        if (sessLastTs >= win7d) cost7d += sessCost;
      }
    } catch (_) {}
  }

  if (totalHistory === 0 && !hasStatsCache && parsedSessions === 0) {
    return null;
  }

  const effective7dTok = Math.max(tok7d, statsCacheTokens7d);
  const rows = [
    {
      label: "5h Activity",
      rightText:
        tok5h > 0
          ? `${formatCompactTokens(tok5h)} tok${cost5h > 0 ? ` · $${formatUsd(cost5h)}` : ""}`
          : prompts5h > 0
            ? `${prompts5h} ${prompts5h === 1 ? "prompt" : "prompts"}`
            : "Idle · 0 tok",
      pct: null,
    },
    {
      label: "7d Activity",
      rightText:
        effective7dTok > 0
          ? `${formatCompactTokens(effective7dTok)} tok${cost7d > 0 ? ` · $${formatUsd(cost7d)}` : ""}`
          : prompts7d > 0
            ? `${prompts7d} ${prompts7d === 1 ? "prompt" : "prompts"}`
            : "Idle · 0 tok",
      pct: null,
    },
  ];

  return {
    subtitle: "local activity",
    cards: [
      {
        title: "Claude Code",
        badge: usesCustomGateway ? "API / Gateway" : "Local Stats",
        readAt: new Date().toISOString(),
        liveMatch: "claude",
        rows,
      },
    ],
  };
}

export async function fetchClaudeProvider({ sleepFn = null } = {}) {
  const baseSpec = {
    id: "claude",
    title: "Claude Code",
    icon: { kind: "image", path: "icons/claude.svg" },
    order: 30,
    liveMatch: "claude",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  const oauth = await readClaudeOauthCredentials();
  if (oauth) {
    const liveQuota = await fetchAnthropicOauthQuota(oauth, sleepFn);
    if (liveQuota) {
      return normalizeGroupPayload({ available: true, ...liveQuota }, baseSpec);
    }
  }

  const fallback = await collectLocalClaudeActivity();
  if (fallback) {
    return normalizeGroupPayload({ available: true, ...fallback }, baseSpec);
  }

  return normalizeGroupPayload({ available: false }, baseSpec);
}

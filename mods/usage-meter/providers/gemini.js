import * as fs from "fs/promises";
import * as herdr from "herdr";
import {
  isChecking,
  safeJsonParse,
  formatCompactTokens,
  normalizeGroupPayload,
} from "./utils.js";

async function collectGeminiChatStats(geminiDir) {
  const tmpDir = `${geminiDir}/tmp`;
  let tok24h = 0;
  let tok7d = 0;
  let sessions7d = 0;
  const now = Date.now();
  const win24h = now - 86_400_000;
  const win7d = now - 7 * 86_400_000;

  try {
    if (!(await fs.exists(tmpDir))) {
      return { tok24h: 0, tok7d: 0, sessions7d: 0 };
    }
    const subdirs = await fs.readdir(tmpDir);
    const sessionFiles = [];
    for (const sub of subdirs.slice(0, 20)) {
      const chatsDir = `${tmpDir}/${sub}/chats`;
      try {
        if (!(await fs.exists(chatsDir))) continue;
        const files = await fs.readdir(chatsDir);
        for (const f of files) {
          if (f.startsWith("session-") && f.endsWith(".json")) {
            sessionFiles.push({ name: f, path: `${chatsDir}/${f}` });
          }
        }
      } catch (_) {}
    }

    sessionFiles.sort((a, b) => b.name.localeCompare(a.name));
    for (const sf of sessionFiles.slice(0, 10)) {
      try {
        const parsed = safeJsonParse(await herdr.readTextFile(sf.path), null);
        if (!parsed || typeof parsed !== "object") continue;
        const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
        const updatedMs = parsed.lastUpdated ? Date.parse(parsed.lastUpdated) : 0;
        if (updatedMs >= win7d) sessions7d += 1;
        for (const m of msgs) {
          const t = m?.tokens;
          if (!t || typeof t !== "object") continue;
          const total =
            Number(t.total) ||
            (Number(t.input) || 0) + (Number(t.output) || 0) + (Number(t.cached) || 0);
          const msgTs = m.timestamp ? Date.parse(m.timestamp) : updatedMs;
          if (msgTs >= win24h) tok24h += total;
          if (msgTs >= win7d) tok7d += total;
        }
      } catch (_) {}
    }
  } catch (_) {}

  return { tok24h, tok7d, sessions7d };
}

export async function fetchGeminiProvider() {
  const baseSpec = {
    id: "gemini",
    title: "Gemini CLI",
    icon: { kind: "svg", path: "icons/gemini.svg" },
    order: 50,
    liveMatch: "gemini",
  };
  if (isChecking()) return normalizeGroupPayload({ available: false }, baseSpec);

  const geminiDir = `${herdr.home()}/.gemini`;
  const oauthPath = `${geminiDir}/oauth_creds.json`;
  const acctsPath = `${geminiDir}/google_accounts.json`;
  const settingsPath = `${geminiDir}/settings.json`;

  let hasOauth = false;
  let hasAccts = false;
  let hasSettings = false;
  try {
    hasOauth = await fs.exists(oauthPath);
    hasAccts = await fs.exists(acctsPath);
    hasSettings = await fs.exists(settingsPath);
  } catch (_) {}

  if (!hasOauth && !hasAccts && !hasSettings) {
    return normalizeGroupPayload({ available: false }, baseSpec);
  }

  let badge = hasOauth ? "Google OAuth" : "Configured";
  if (hasSettings) {
    try {
      const s = safeJsonParse(await herdr.readTextFile(settingsPath), null);
      const authType = String(
        s?.security?.auth?.selectedType || s?.selectedAuthType || "",
      ).toLowerCase();
      if (authType.includes("vertex")) badge = "Vertex AI";
      else if (authType.includes("api-key") || authType.includes("apikey")) badge = "API Key";
      else if (authType.includes("oauth")) badge = "Google OAuth";
    } catch (_) {}
  }

  const stats = await collectGeminiChatStats(geminiDir);
  const rows = [
    {
      label: "24h Activity",
      rightText: stats.tok24h > 0 ? `${formatCompactTokens(stats.tok24h)} tok` : "Idle · 0 tok",
      pct: null,
    },
    {
      label: "7d Activity",
      rightText:
        stats.tok7d > 0
          ? `${formatCompactTokens(stats.tok7d)} tok · ${stats.sessions7d} sess`
          : "Idle · 0 tok",
      pct: null,
    },
  ];

  return normalizeGroupPayload(
    {
      available: true,
      subtitle: "local cli",
      cards: [
        {
          title: "Gemini CLI",
          badge,
          readAt: new Date().toISOString(),
          liveMatch: "gemini",
          rows,
        },
      ],
    },
    baseSpec,
  );
}

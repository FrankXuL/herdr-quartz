import * as herdr from "herdr";
import {
  isChecking,
  resolveDataDir,
  expandPathVars,
  safeJsonParse,
  getByDotPath,
  formatUsd,
  formatCompactTokens,
  fetchJsonWithTimeout,
  normalizeGroupPayload,
} from "./utils.js";

/**
 * Loads user-defined custom providers from `${HERDR_APP_HOME}/data/usage-meter/custom-providers.json`.
 *
 * Supported provider types:
 * 1) `"type": "command"`:
 *    Executes `command` + `args` via `herdr.exec(...)` and parses JSON stdout:
 *    `{ id, title, subtitle, badge, cards: [{ title, badge, rows: [{ label, rightText, pct, subText, resetsAt }], pills?: [...] }] }`
 *
 * 2) `"type": "http"`:
 *    Declarative HTTP JSON endpoint + env/file header auth + dot-path field mapping:
 *    `{ id, type: "http", title, url, method?, headers?, auth?: { header, prefix?, env?, file?, jsonPath? }, mapping: { ... } }`
 */
export async function loadCustomProviderSpecs() {
  if (isChecking()) return [];
  const cfgPath = `${resolveDataDir()}/custom-providers.json`;
  try {
    // readTextFile, not fs.exists: fs/promises only reads under the home folder, and
    // HERDR_APP_HOME can be elsewhere. It returns null for a missing file.
    const raw = await herdr.readTextFile(cfgPath);
    if (raw === null) return [];
    const parsed = safeJsonParse(raw, null);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.providers)
        ? parsed.providers
        : [];
    return list
      .filter((item) => item && typeof item === "object" && item.enabled !== false && item.id)
      .map((item, idx) => ({
        ...item,
        id: String(item.id).trim(),
        isCustom: true,
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : 20 + idx,
      }));
  } catch (_) {
    return [];
  }
}

async function resolveEnvVar(varName) {
  const clean = String(varName ?? "").trim();
  if (!clean || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) return "";
  try {
    const res = await herdr.exec("/usr/bin/printenv", [clean], { timeout: 2_500 });
    if (res.code === 0 && typeof res.stdout === "string") {
      return res.stdout.trim();
    }
  } catch (_) {}
  return "";
}

async function resolveSecretFromFile(fileSpec, jsonPath = "") {
  const expanded = expandPathVars(fileSpec);
  if (!expanded) return "";
  try {
    const raw = await herdr.readTextFile(expanded);
    if (typeof raw !== "string" || !raw.trim()) return "";
    if (jsonPath) {
      const obj = safeJsonParse(raw, null);
      const val = getByDotPath(obj, jsonPath);
      return val !== undefined && val !== null ? String(val).trim() : "";
    }
    return raw.trim();
  } catch (_) {
    return "";
  }
}

async function interpolateHeaderValue(val) {
  let out = String(val ?? "");
  const envMatches = [...out.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)];
  for (const m of envMatches) {
    const resolved = await resolveEnvVar(m[1]);
    if (!resolved) return { missingSecret: true, value: "" };
    out = out.replace(m[0], resolved);
  }

  const fileMatches = [...out.matchAll(/\$\{file:([^}#]+)(?:#([^}]+))?\}/g)];
  for (const m of fileMatches) {
    const resolved = await resolveSecretFromFile(m[1], m[2] || "");
    if (!resolved) return { missingSecret: true, value: "" };
    out = out.replace(m[0], resolved);
  }

  return { missingSecret: false, value: out };
}

function formatMappedNumber(num, fmt) {
  if (!Number.isFinite(num)) return "";
  if (fmt === "usd") return `$${formatUsd(num)}`;
  if (fmt === "tokens") return formatCompactTokens(num);
  if (fmt === "percent") return `${Math.round(num)}%`;
  return String(Math.round(num * 100) / 100);
}

function mapHttpResponseToGroup(body, spec) {
  const mapping = spec.mapping && typeof spec.mapping === "object" ? spec.mapping : {};
  const fmtDefault = mapping.format || "usd";
  const badgeFromPath = mapping.badgePath ? getByDotPath(body, mapping.badgePath) : null;
  const cardBadge = String(badgeFromPath || mapping.badge || spec.badge || "Active").trim();
  const cardTitle = String(
    (mapping.cardTitlePath ? getByDotPath(body, mapping.cardTitlePath) : null) ||
      mapping.cardTitle ||
      spec.title ||
      spec.id,
  ).trim();
  const subtitleFromPath = mapping.subtitlePath ? getByDotPath(body, mapping.subtitlePath) : null;
  const subtitle = String(subtitleFromPath ?? mapping.subtitle ?? spec.subtitle ?? "HTTP").trim();

  const rowSpecs = Array.isArray(mapping.rows) ? mapping.rows : [];
  const rows = [];

  for (const rs of rowSpecs) {
    if (!rs || typeof rs !== "object") continue;
    const fmt = rs.format || fmtDefault;
    const rawUsed = rs.usedPath ? Number(getByDotPath(body, rs.usedPath)) : NaN;
    const rawTotal = rs.totalPath ? Number(getByDotPath(body, rs.totalPath)) : NaN;
    const rawRem = rs.remainingPath ? Number(getByDotPath(body, rs.remainingPath)) : NaN;
    const rawPct = rs.pctPath ? Number(getByDotPath(body, rs.pctPath)) : NaN;

    const total = Number.isFinite(rawTotal) ? rawTotal : NaN;
    const used = Number.isFinite(rawUsed)
      ? rawUsed
      : Number.isFinite(total) && Number.isFinite(rawRem)
        ? Math.max(0, total - rawRem)
        : NaN;
    const remaining = Number.isFinite(rawRem)
      ? rawRem
      : Number.isFinite(total) && Number.isFinite(used)
        ? Math.max(0, total - used)
        : NaN;

    let pct = null;
    if (Number.isFinite(rawPct)) {
      pct = Math.max(0, Math.min(100, rawPct));
    } else if (Number.isFinite(remaining) && Number.isFinite(total) && total > 0) {
      pct = Math.max(0, Math.min(100, (remaining / total) * 100));
    }

    let rightText = "";
    if (rs.rightTextPath) {
      const v = getByDotPath(body, rs.rightTextPath);
      if (v !== undefined && v !== null) {
        rightText = Number.isFinite(Number(v)) ? formatMappedNumber(Number(v), fmt) : String(v);
      }
    } else if (typeof rs.rightTemplate === "string" && rs.rightTemplate) {
      rightText = rs.rightTemplate
        .replace(/\$\{remaining\}/g, Number.isFinite(remaining) ? formatUsd(remaining) : "0.00")
        .replace(/\$\{used\}/g, Number.isFinite(used) ? formatUsd(used) : "0.00")
        .replace(/\$\{total\}/g, Number.isFinite(total) ? formatUsd(total) : "0.00");
    } else if (Number.isFinite(remaining) && Number.isFinite(total)) {
      rightText = `${formatMappedNumber(remaining, fmt)} / ${formatMappedNumber(total, fmt)}`;
    } else if (Number.isFinite(remaining)) {
      rightText = formatMappedNumber(remaining, fmt);
    } else if (Number.isFinite(used)) {
      rightText = formatMappedNumber(used, fmt);
    }

    const subVal = rs.subTextPath ? getByDotPath(body, rs.subTextPath) : undefined;
    const resetVal = rs.resetsAtPath ? getByDotPath(body, rs.resetsAtPath) : undefined;

    rows.push({
      label: String(rs.label || "Quota").trim(),
      rightText,
      pct,
      subText: subVal !== undefined && subVal !== null ? String(subVal) : "",
      resetsAt: typeof resetVal === "string" ? resetVal : undefined,
    });
  }

  return normalizeGroupPayload(
    {
      id: spec.id,
      available: true,
      title: spec.title || spec.id,
      subtitle,
      cards: [
        {
          title: cardTitle,
          badge: cardBadge,
          readAt: new Date().toISOString(),
          liveMatch: spec.liveMatch || spec.id,
          rows,
        },
      ],
    },
    spec,
  );
}

async function executeHttpProvider(spec, sleepFn) {
  const url = expandPathVars(String(spec.url || "").trim());
  if (!url) return normalizeGroupPayload({ available: false }, spec);

  const headers = { Accept: "application/json" };
  if (spec.headers && typeof spec.headers === "object") {
    for (const [k, v] of Object.entries(spec.headers)) {
      const interp = await interpolateHeaderValue(v);
      if (interp.missingSecret) {
        return normalizeGroupPayload({ available: false }, spec);
      }
      headers[k] = interp.value;
    }
  }

  if (spec.auth && typeof spec.auth === "object") {
    const hdrName = String(spec.auth.header || "Authorization").trim();
    const prefix = spec.auth.prefix !== undefined ? String(spec.auth.prefix) : "Bearer ";
    let secret = "";
    if (spec.auth.file) {
      secret = await resolveSecretFromFile(spec.auth.file, spec.auth.jsonPath || "");
    }
    if (!secret && spec.auth.env) {
      secret = await resolveEnvVar(spec.auth.env);
    }
    if (!secret) {
      return normalizeGroupPayload({ available: false }, spec);
    }
    headers[hdrName] = `${prefix}${secret}`;
  }

  try {
    const resp = await fetchJsonWithTimeout(
      url,
      {
        method: String(spec.method || "GET").toUpperCase(),
        headers,
        ...(spec.body ? { body: typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body) } : {}),
      },
      sleepFn,
      Number(spec.timeoutMs) || 10_000,
    );
    if (!resp.ok || !resp.data || typeof resp.data !== "object") {
      return normalizeGroupPayload(
        {
          available: true,
          subtitle: "error",
          error: `HTTP ${resp.status || "request failed"}`,
          cards: [],
        },
        spec,
      );
    }
    if (Array.isArray(resp.data.cards)) {
      return normalizeGroupPayload(resp.data, spec);
    }
    return mapHttpResponseToGroup(resp.data, spec);
  } catch (err) {
    return normalizeGroupPayload(
      {
        available: true,
        subtitle: "error",
        error: String(err?.message || err || "HTTP provider error"),
        cards: [],
      },
      spec,
    );
  }
}

async function executeCommandProvider(spec) {
  const cmd = expandPathVars(String(spec.command || "").trim());
  if (!cmd) return normalizeGroupPayload({ available: false }, spec);
  const args = Array.isArray(spec.args) ? spec.args.map((a) => expandPathVars(String(a ?? ""))) : [];
  const cwd = spec.cwd ? expandPathVars(String(spec.cwd)) : undefined;
  const timeout = Number(spec.timeoutMs) || 15_000;

  try {
    const res = await herdr.exec(cmd, args, { ...(cwd ? { cwd } : {}), timeout });
    if (res.code !== 0 && (!res.stdout || !res.stdout.trim())) {
      const errText = String(res.stderr ?? "").trim() || `${cmd} exited with code ${res.code}`;
      return normalizeGroupPayload(
        {
          available: true,
          subtitle: "error",
          error: errText,
          cards: [],
        },
        spec,
      );
    }
    const parsed = safeJsonParse(res.stdout, null);
    if (!parsed || typeof parsed !== "object") {
      return normalizeGroupPayload(
        {
          available: true,
          subtitle: "error",
          error: "Custom command did not return valid JSON",
          cards: [],
        },
        spec,
      );
    }
    return normalizeGroupPayload(parsed, spec);
  } catch (err) {
    return normalizeGroupPayload(
      {
        available: true,
        subtitle: "error",
        error: String(err?.message || err || "Custom command failed"),
        cards: [],
      },
      spec,
    );
  }
}

export async function fetchCustomProvider(spec, { sleepFn = null } = {}) {
  if (isChecking() || !spec || typeof spec !== "object") {
    return normalizeGroupPayload({ available: false }, spec || {});
  }
  const kind = String(spec.type || "command").toLowerCase();
  if (kind === "http") {
    return executeHttpProvider(spec, sleepFn);
  }
  return executeCommandProvider(spec);
}

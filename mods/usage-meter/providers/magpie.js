import * as fs from "fs/promises";
import * as herdr from "herdr";
import { isChecking, safeJsonParse, fetchJsonWithTimeout } from "./utils.js";

const CARDS_FRESH_MS = 60_000;
const STALE_REVALIDATE_MS = 60_000;

function isProviderCard(card, providerName) {
  const want = String(providerName || "").trim().toLowerCase();
  if (!want || !card || typeof card !== "object") return false;
  return String(card.provider || "").trim().toLowerCase() === want;
}

async function resolveMagpieGateway() {
  const gwPath = `${herdr.home()}/.config/magpie/gateway.json`;
  let addr = "127.0.0.1:3425";
  try {
    if (!(await fs.exists(gwPath))) {
      return { configured: false, addr };
    }
    const cfg = safeJsonParse(await herdr.readTextFile(gwPath), null);
    if (typeof cfg?.addr === "string" && cfg.addr.trim()) {
      addr = cfg.addr.trim();
    }
    return { configured: true, addr };
  } catch (_) {
    return { configured: false, addr };
  }
}

function cardsFresh60s(cards, now = Date.now()) {
  if (!Array.isArray(cards) || cards.length === 0) return false;
  for (const c of cards) {
    const readMs = c?.readAt ? Date.parse(c.readAt) : NaN;
    if (!Number.isFinite(readMs) || now - readMs > CARDS_FRESH_MS) return false;
    for (const w of Array.isArray(c?.windows) ? c.windows : []) {
      const resetMs = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (Number.isFinite(resetMs) && resetMs < now - 5_000) return false;
    }
  }
  return true;
}

function needsRevalidate(cards, now = Date.now()) {
  for (const c of Array.isArray(cards) ? cards : []) {
    const readMs = c?.readAt ? Date.parse(c.readAt) : NaN;
    if (Number.isFinite(readMs) && now - readMs > STALE_REVALIDATE_MS) return true;
    for (const w of Array.isArray(c?.windows) ? c.windows : []) {
      const resetMs = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (Number.isFinite(resetMs) && resetMs < now - 5_000) return true;
    }
  }
  return false;
}

async function fetchCardsFastHttp(addr, providerName, sleepFn) {
  try {
    const resp = await fetchJsonWithTimeout(
      `http://${addr}/v1/magpie/quotas/cards`,
      {},
      sleepFn,
      2_000,
    );
    const reachable = Boolean(resp && resp.status > 0 && !resp.timedOut);
    if (!resp?.ok || !resp.data) {
      return { reachable, status: Number(resp?.status) || 0, cards: null };
    }
    const list = Array.isArray(resp.data?.data)
      ? resp.data.data
      : Array.isArray(resp.data)
        ? resp.data
        : null;
    return {
      reachable: true,
      status: Number(resp.status) || 200,
      cards: list ? list.filter((c) => isProviderCard(c, providerName)) : null,
    };
  } catch (_) {
    return { reachable: false, status: 0, cards: null };
  }
}

async function refreshProviderFastHttp(addr, providerName, sleepFn) {
  try {
    const resp = await fetchJsonWithTimeout(
      `http://${addr}/v1/magpie/quotas/refresh?provider=${encodeURIComponent(providerName)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      sleepFn,
      7_500,
    );
    if (!resp.ok) return null;
    const inlineList = Array.isArray(resp.data?.data)
      ? resp.data.data
      : Array.isArray(resp.data)
        ? resp.data
        : null;
    const inlineCards = inlineList
      ? inlineList.filter((c) => isProviderCard(c, providerName))
      : [];
    if (inlineCards.length > 0) {
      return { rawCards: inlineCards, needsFollowup: false };
    }
    const follow = await fetchCardsFastHttp(addr, providerName, sleepFn);
    if (follow.cards && follow.cards.length > 0) {
      return { rawCards: follow.cards, needsFollowup: false };
    }
  } catch (_) {}
  return null;
}

async function fetchLegacyGateway(addr, providerName, sleepFn) {
  try {
    const resp = await fetchJsonWithTimeout(
      `http://${addr}/v1/magpie/quotas`,
      {},
      sleepFn,
      2_500,
    );
    if (!resp.ok || !resp.data) return null;
    const list = Array.isArray(resp.data?.data) ? resp.data.data : [];
    const cards = list.filter((c) => isProviderCard(c, providerName));
    if (cards.length > 0) {
      return { rawCards: cards, needsFollowup: needsRevalidate(cards) };
    }
  } catch (_) {}
  return null;
}

export async function fetchMagpieProviderCards(providerName, { force = false, sleepFn = null } = {}) {
  if (isChecking()) return null;
  const cleanProvider = String(providerName || "").trim().toLowerCase();
  if (!cleanProvider) return null;

  const gw = await resolveMagpieGateway();
  if (!gw.configured) return null;

  if (force) {
    const refreshed = await refreshProviderFastHttp(gw.addr, cleanProvider, sleepFn);
    if (refreshed) return refreshed;

    const fast = await fetchCardsFastHttp(gw.addr, cleanProvider, sleepFn);
    if (fast.cards && fast.cards.length > 0) {
      return { rawCards: fast.cards, needsFollowup: needsRevalidate(fast.cards) };
    }
    if (fast.reachable && fast.status === 404) {
      return fetchLegacyGateway(gw.addr, cleanProvider, sleepFn);
    }
    return null;
  }

  const fast = await fetchCardsFastHttp(gw.addr, cleanProvider, sleepFn);
  if (fast.cards !== null) {
    if (fast.cards.length > 0 && cardsFresh60s(fast.cards)) {
      return { rawCards: fast.cards, needsFollowup: false };
    }
    if (fast.cards.length > 0) {
      return (
        (await refreshProviderFastHttp(gw.addr, cleanProvider, sleepFn)) || {
          rawCards: fast.cards,
          needsFollowup: needsRevalidate(fast.cards),
        }
      );
    }
    return null;
  }

  if (fast.reachable && fast.status === 404) {
    return fetchLegacyGateway(gw.addr, cleanProvider, sleepFn);
  }
  return null;
}

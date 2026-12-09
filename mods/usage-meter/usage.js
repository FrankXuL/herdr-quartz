import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Popup, ScrollHandle, Scrollbar } from "gpui-base";
import * as fs from "fs/promises";
import os from "os";
import * as herdr from "herdr";
import {
  LiveRouting,
  hexAlpha,
  validGpuiColor,
  matchesLivePattern,
} from "./live-routing.js";
import {
  BUILTIN_PROVIDER_DEFS,
  loadCustomProviderSpecs,
  fetchCustomProvider,
} from "./providers/index.js";
import {
  isChecking,
  resolveDataDir,
  expandPathVars,
  safeJsonParse,
  formatRelativeAge,
  formatReset,
} from "./providers/utils.js";

const GROUPS_CACHE_KEY = "usage.groups.v2";
const HIDDEN_PROVIDERS_KEY = "usage.hiddenProviders.v1";
const PROVIDER_ORDER_KEY = "usage.providerOrder.v1";
const HIDDEN_ACCOUNTS_KEY = "usage.hiddenAccounts.v1";

const POLL_MS = 90_000;
const DEFAULT_STALE_OPEN_MS = 30_000;
const AGY_AUTO_REFRESH_COOLDOWN_MS = 30_000;
const AGY_CLI_BACKOFF_MS = [180_000, 360_000, 900_000, 1_800_000];
const MAGPIE_MIN_REFRESH_WINDOW_MS = 30_500;
const HOVER_LEAVE_MS = 180;

const SECTION_GAP = 10;
const FILTER_ROW_H = 24;
const FILTER_ROW_GAP = 3;
const FILTER_ACCOUNT_H = 20;
const FILTER_ACCOUNT_GAP = 2;
const DRAG_ACTIVATION_PX = 4;

let pasteTempSeq = 0;

function computeSlotLayout(ids, heightForId, gap) {
  const tops = new Map();
  const heights = new Map();
  let y = 0;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const h = Math.max(0, Number(heightForId(id)) || 0);
    tops.set(id, y);
    heights.set(id, h);
    y += h;
    if (i < ids.length - 1) y += gap;
  }
  return { tops, heights, totalH: y };
}

function computeLiveDragTargetOrder(ids, draggedId, dragTop, heightForId, gap) {
  const order = Array.isArray(ids) ? ids.slice() : [];
  if (!draggedId || order.length < 2 || !order.includes(draggedId)) {
    return { order, changed: false };
  }

  let changed = false;
  const maxIterations = order.length * 2;
  for (let step = 0; step < maxIterations; step += 1) {
    const { tops, heights } = computeSlotLayout(order, heightForId, gap);
    const idx = order.indexOf(draggedId);
    const dragH = heights.get(draggedId) || 0;

    if (idx > 0) {
      const prevId = order[idx - 1];
      const prevTop = tops.get(prevId) ?? 0;
      const prevH = heights.get(prevId) || 0;
      if (dragTop < prevTop + prevH * 0.5) {
        order[idx] = prevId;
        order[idx - 1] = draggedId;
        changed = true;
        continue;
      }
    }

    if (idx < order.length - 1) {
      const nextId = order[idx + 1];
      const nextTop = tops.get(nextId) ?? 0;
      const nextH = heights.get(nextId) || 0;
      if (dragTop + dragH > nextTop + nextH * 0.5) {
        order[idx] = nextId;
        order[idx + 1] = draggedId;
        changed = true;
        continue;
      }
    }

    break;
  }

  return { order, changed };
}

function sectionTimestamp(cards, fetchedAt) {
  let latestCard = 0;
  for (const c of Array.isArray(cards) ? cards : []) {
    const ms = c?.readAt ? Date.parse(c.readAt) : NaN;
    if (Number.isFinite(ms) && ms > latestCard) latestCard = ms;
  }
  if (latestCard > 0) return latestCard;
  return Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : 0;
}

function renderGroupIcon(iconDesc, t) {
  const kind = iconDesc?.kind === "image" ? "image" : "svg";
  const p = iconDesc?.path || "mods/usage-meter/providers/relay.svg";
  if (kind === "image") {
    return image(p).size(14).flex_none();
  }
  return svg(p).size(14).flex_none().text_color(t.accent);
}

export class UsagePopover {
  constructor(cx) {
    this.disposed = false;
    this.open = false;
    this.showFilters = false;
    this.hover = { btn: false, card: false };
    this.cardScroll = ScrollHandle.new();

    this.leaveTask = null;
    this.followupTasks = new Map();
    this.agyCooldownTask = null;
    this.bootTask = null;
    this.pollTask = null;
    this.copiedTask = null;

    this.customSpecs = [];
    this.groups = new Map();
    this.inflight = new Map();
    this.loadingById = new Map();
    this.pendingForce = new Set();
    this.agyPendingPostTurn = false;
    this.lastAgyAutoRefreshAt = 0;
    this.agyCliFailureCount = 0;
    this.agyCliBackoffUntil = 0;
    this._manualLoading = false;
    this.error = null;

    // UI state for optional custom provider interactive actions (e.g. token update drawers).
    this.expandedActionGroup = new Set();
    this.copiedActionKey = null;
    this.actionHints = new Map();
    this.sectionHeights = new Map();
    this.dragState = null;

    const rawHidden = safeJsonParse(localStorage.getItem(HIDDEN_PROVIDERS_KEY), {});
    this.hiddenProviders =
      rawHidden && typeof rawHidden === "object" && !Array.isArray(rawHidden) ? rawHidden : {};

    const rawHiddenAccounts = safeJsonParse(localStorage.getItem(HIDDEN_ACCOUNTS_KEY), {});
    this.hiddenAccounts =
      rawHiddenAccounts && typeof rawHiddenAccounts === "object" && !Array.isArray(rawHiddenAccounts)
        ? rawHiddenAccounts
        : {};

    const rawOrder = safeJsonParse(localStorage.getItem(PROVIDER_ORDER_KEY), []);
    this.providerOrder = Array.isArray(rawOrder)
      ? Array.from(new Set(rawOrder.map((id) => String(id || "").trim()).filter(Boolean)))
      : [];

    const cachedGroups = safeJsonParse(localStorage.getItem(GROUPS_CACHE_KEY), null);
    if (Array.isArray(cachedGroups)) {
      for (const g of cachedGroups) {
        if (g && typeof g === "object" && g.id && g.available) {
          this.groups.set(String(g.id), g);
        }
      }
    }

    this.live = new LiveRouting(cx, {
      onQuotaRefresh: (asyncCx, payload = {}) => {
        const keys = Array.isArray(payload?.keys) ? payload.keys : [];
        if (keys.length === 0) return Promise.resolve();
        return this.handlePostTurnRefresh(asyncCx, keys);
      },
    });

    // Nothing is read or fetched until the card opens: at start only the custom
    // providers' list (for post-turn refreshes), then a poll while it's open.
    if (!isChecking() && cx?.timer) {
      this.bootTask = cx.timer.after(60, (asyncCx) => {
        this.bootTask = null;
        asyncCx.spawn(async () => { this.customSpecs = await loadCustomProviderSpecs(); });
      });
      this.pollTask = cx.timer.every(POLL_MS, (asyncCx) => {
        if (this.open) this.refresh(asyncCx);
      });
    }
  }

  get cards() {
    const out = [];
    for (const g of this.sortedAvailableGroups()) {
      if (this.isGroupShown(g)) out.push(...this.visibleCards(g));
    }
    return out;
  }

  accountKey(card) {
    return String(card?.accountUser || card?.title || "").trim();
  }

  isAccountHidden(groupId, card) {
    return Boolean(this.hiddenAccounts[`${groupId}::${this.accountKey(card)}`]);
  }

  visibleCards(g) {
    const cards = Array.isArray(g?.cards) ? g.cards : [];
    return cards.filter((c) => !this.isAccountHidden(g.id, c));
  }

  isGroupShown(g) {
    if (!g || this.hiddenProviders[g.id]) return false;
    return !(g.cards?.length > 0) || this.visibleCards(g).length > 0;
  }

  /** Accounts listed under a provider in the filter: only when there is a choice to make or one to undo. */
  filterAccounts(g) {
    const cards = Array.isArray(g?.cards) ? g.cards : [];
    if (cards.length < 2 && !cards.some((c) => this.isAccountHidden(g.id, c))) return [];
    const seen = new Set();
    const out = [];
    for (const c of cards) {
      const key = this.accountKey(c);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, hidden: this.isAccountHidden(g.id, c) });
    }
    return out;
  }

  filterEntryHeight(g) {
    const n = this.filterAccounts(g).length;
    return n > 0 ? FILTER_ROW_H + n * (FILTER_ACCOUNT_H + FILTER_ACCOUNT_GAP) : FILTER_ROW_H;
  }

  hiddenAccountCount(groups) {
    let n = 0;
    for (const g of groups) {
      if (this.hiddenProviders[g.id]) continue;
      n += (g.cards?.length ?? 0) - this.visibleCards(g).length;
    }
    return n;
  }

  get loading() {
    if (this._manualLoading) return true;
    for (const v of this.loadingById.values()) {
      if (v) return true;
    }
    return false;
  }

  set loading(val) {
    this._manualLoading = Boolean(val);
  }

  /** Fast-path loading state for `#usage-refresh` (doesn't lock button for warm background `agy` check). */
  get fastLoading() {
    if (this._manualLoading) return true;
    for (const [id, busy] of this.loadingById.entries()) {
      if (!busy) continue;
      if (id === "antigravity" && (this.groups.get("antigravity")?.cards?.length ?? 0) > 0) {
        continue;
      }
      return true;
    }
    return false;
  }

  isProviderLoading(id) {
    return Boolean(this.loadingById.get(id));
  }

  sortedAvailableGroups() {
    const list = [];
    for (const g of this.groups.values()) {
      if (g && g.available) list.push(g);
    }
    const rank = new Map();
    for (let i = 0; i < this.providerOrder.length; i += 1) {
      rank.set(this.providerOrder[i], i);
    }
    return list.sort((a, b) => {
      const rankA = rank.has(a.id) ? rank.get(a.id) : null;
      const rankB = rank.has(b.id) ? rank.get(b.id) : null;
      if (rankA !== null && rankB !== null) return rankA - rankB;
      if (rankA !== null) return -1;
      if (rankB !== null) return 1;
      const ordA = Number.isFinite(Number(a.order)) ? Number(a.order) : 50;
      const ordB = Number.isFinite(Number(b.order)) ? Number(b.order) : 50;
      if (ordA !== ordB) return ordA - ordB;
      return String(a.title || a.id).localeCompare(String(b.title || b.id));
    });
  }

  persistCache() {
    if (isChecking()) return;
    try {
      const serializable = this.sortedAvailableGroups();
      localStorage.setItem(GROUPS_CACHE_KEY, JSON.stringify(serializable));
    } catch (_) {}
  }

  persistHiddenProviders() {
    if (isChecking()) return;
    try {
      localStorage.setItem(HIDDEN_PROVIDERS_KEY, JSON.stringify(this.hiddenProviders));
    } catch (_) {}
  }

  persistHiddenAccounts() {
    if (isChecking()) return;
    try {
      localStorage.setItem(HIDDEN_ACCOUNTS_KEY, JSON.stringify(this.hiddenAccounts));
    } catch (_) {}
  }

  persistProviderOrder() {
    if (isChecking()) return;
    try {
      localStorage.setItem(PROVIDER_ORDER_KEY, JSON.stringify(this.providerOrder));
    } catch (_) {}
  }

  syncOrderFromSubset(subsetOrder, { persist = true } = {}, cx = null) {
    if (!Array.isArray(subsetOrder) || subsetOrder.length === 0) return;
    const full = this.sortedAvailableGroups().map((g) => g.id);
    const subsetSet = new Set(subsetOrder);
    let k = 0;
    const merged = full.map((id) => (subsetSet.has(id) && k < subsetOrder.length ? subsetOrder[k++] : id));
    const present = new Set(merged);
    const trailingOffline = this.providerOrder.filter((id) => !present.has(id));
    this.providerOrder = [...merged, ...trailingOffline];
    if (persist) {
      this.persistProviderOrder();
      this.persistCache();
    }
    cx?.notify?.();
  }

  reorderProvider(fromId, toId, cx) {
    const src = String(fromId || "").trim();
    const dst = String(toId || "").trim();
    if (!src || !dst || src === dst) return;

    const currentIds = this.sortedAvailableGroups().map((g) => g.id);
    const fromIdx = currentIds.indexOf(src);
    const toIdx = currentIds.indexOf(dst);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

    currentIds.splice(fromIdx, 1);
    currentIds.splice(toIdx, 0, src);
    this.syncOrderFromSubset(currentIds, { persist: true }, cx);
  }

  moveProviderBy(id, delta, cx) {
    const target = String(id || "").trim();
    if (!target || !Number.isFinite(delta) || delta === 0) return;

    const currentIds = this.sortedAvailableGroups().map((g) => g.id);
    const idx = currentIds.indexOf(target);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= currentIds.length) return;
    this.reorderProvider(target, currentIds[nextIdx], cx);
  }

  resetProviderOrder(cx) {
    this.providerOrder = [];
    this.persistProviderOrder();
    this.persistCache();
    cx?.notify?.();
  }

  finishDrag(cx) {
    const drag = this.dragState;
    this.dragState = null;
    if (drag?.moved) {
      this.persistProviderOrder();
      this.persistCache();
    }
    cx?.notify?.();
  }

  handleDragMove(e, cx) {
    const drag = this.dragState;
    if (!drag || drag.scope === "filter-click") return;

    const pointerY = e?.position?.y ?? drag.startPointerY;
    const rawDeltaY = pointerY - drag.startPointerY;
    if (!drag.dragging) {
      if (Math.abs(rawDeltaY) < DRAG_ACTIVATION_PX) return;
      drag.dragging = true;
    }

    const zoom = Math.max(0.5, Number(herdr.settings()?.zoom) || 1);
    const scale = drag.scale > 0 ? drag.scale : zoom;
    const maxTop = Math.max(0, drag.totalH - drag.dragH);
    const nextTop = Math.max(0, Math.min(maxTop, drag.startSlotY + rawDeltaY / scale));
    drag.dragTop = nextTop;

    const availableGroups = this.sortedAvailableGroups();
    if (drag.scope === "section") {
      const visibleIds = availableGroups
        .filter((g) => this.isGroupShown(g))
        .map((g) => g.id);
      const { order, changed } = computeLiveDragTargetOrder(
        visibleIds,
        drag.id,
        nextTop,
        (id) => this.sectionHeights.get(id) || 0,
        SECTION_GAP,
      );
      if (changed) {
        drag.moved = true;
        this.syncOrderFromSubset(order, { persist: false });
      }
    } else if (drag.scope === "filter") {
      const allIds = availableGroups.map((g) => g.id);
      const byId = new Map(availableGroups.map((g) => [g.id, g]));
      const { order, changed } = computeLiveDragTargetOrder(
        allIds,
        drag.id,
        nextTop,
        (id) => this.filterEntryHeight(byId.get(id)),
        FILTER_ROW_GAP,
      );
      if (changed) {
        drag.moved = true;
        this.syncOrderFromSubset(order, { persist: false });
      }
    }

    cx?.notify?.();
  }

  toggleAccountVisibility(groupId, key, cx) {
    const k = `${groupId}::${key}`;
    if (this.hiddenAccounts[k]) {
      delete this.hiddenAccounts[k];
    } else {
      this.hiddenAccounts[k] = true;
    }
    this.persistHiddenAccounts();
    cx.notify();
  }

  toggleProviderVisibility(id, cx) {
    if (!id) return;
    if (this.hiddenProviders[id]) {
      delete this.hiddenProviders[id];
    } else {
      this.hiddenProviders[id] = true;
    }
    this.persistHiddenProviders();
    // Shown again: fetch it now.
    if (!this.hiddenProviders[id]) {
      const spec = this.customSpecs.find((s) => s.id === id);
      if (spec) this.refreshCustom(spec, cx, { force: true });
      else this.refreshBuiltin(id, cx, { force: true });
    }
    cx.notify();
  }

  dispose() {
    this.disposed = true;
    this.dragState = null;
    this.live?.dispose();
    if (this.cardScroll) {
      try {
        this.cardScroll.release();
      } catch (_) {}
      this.cardScroll = null;
    }
    for (const key of [
      "leaveTask",
      "agyCooldownTask",
      "bootTask",
      "pollTask",
      "copiedTask",
    ]) {
      if (this[key]) {
        try {
          this[key].cancel();
        } catch (_) {}
        this[key] = null;
      }
    }
    for (const task of this.followupTasks.values()) {
      try {
        task.cancel();
      } catch (_) {}
    }
    this.followupTasks.clear();
  }

  closePopup(cx) {
    if (this.leaveTask) {
      this.leaveTask.cancel();
      this.leaveTask = null;
    }
    if (this.dragState?.moved) {
      this.persistProviderOrder();
      this.persistCache();
    }
    this.dragState = null;
    this.hover.card = false;
    if (this.open) {
      this.open = false;
      cx.notify();
    }
  }

  toggle(cx) {
    if (this.leaveTask) {
      this.leaveTask.cancel();
      this.leaveTask = null;
    }
    if (this.open) {
      this.open = false;
      if (this.dragState?.moved) {
        this.persistProviderOrder();
        this.persistCache();
      }
      this.dragState = null;
      this.hover.card = false;
      cx.notify();
      return;
    }
    this.open = true;
    this.hover.card = false;
    this.refreshStaleOnOpen(cx);
    cx.notify();
  }

  setHover(part, on, cx) {
    this.hover[part] = on;
    if (this.leaveTask) {
      this.leaveTask.cancel();
      this.leaveTask = null;
    }
    if (this.dragState) return;
    if (!this.hover.btn && !this.hover.card && this.open) {
      this.leaveTask = cx.timer.after(HOVER_LEAVE_MS, (timerCx) => {
        this.leaveTask = null;
        if (!this.hover.btn && !this.hover.card && this.open && !this.dragState) {
          this.open = false;
          this.dragState = null;
          this.hover.card = false;
          timerCx.notify();
        }
      });
    }
  }

  /** Trailing 30s cooldown protection for post-turn Antigravity `/usage` refreshes. */
  scheduleAutoAntigravityRefresh(cx) {
    if (this.disposed || !cx?.timer || this.hiddenProviders.antigravity) {
      return Promise.resolve();
    }
    const now = Date.now();
    const prevFetchedAt = this.groups.get("antigravity")?.fetchedAt || 0;
    const lastAt = Math.max(this.lastAgyAutoRefreshAt || 0, prevFetchedAt);
    const elapsed = now - lastAt;
    const busy = this.inflight.has("antigravity");

    if (busy || elapsed < AGY_AUTO_REFRESH_COOLDOWN_MS) {
      if (busy) {
        this.agyPendingPostTurn = true;
      }
      const waitMs = busy
        ? AGY_AUTO_REFRESH_COOLDOWN_MS
        : Math.max(250, Math.round(AGY_AUTO_REFRESH_COOLDOWN_MS - elapsed + 50));
      if (this.agyCooldownTask) {
        this.agyCooldownTask.cancel();
        this.agyCooldownTask = null;
      }
      this.agyCooldownTask = cx.timer.after(waitMs, (tCx) => {
        this.agyCooldownTask = null;
        this.scheduleAutoAntigravityRefresh(tCx);
      });
      return Promise.resolve();
    }

    if (this.agyCooldownTask) {
      this.agyCooldownTask.cancel();
      this.agyCooldownTask = null;
    }
    this.agyPendingPostTurn = false;
    this.lastAgyAutoRefreshAt = now;
    return this.refreshBuiltin("antigravity", cx);
  }

  handlePostTurnRefresh(cx, keys) {
    if (isChecking() || this.disposed) return Promise.resolve();
    const tasks = [];

    for (const def of BUILTIN_PROVIDER_DEFS) {
      if (this.hiddenProviders[def.id]) continue;
      const matched = keys.some((k) => matchesLivePattern(k, def.liveMatch || def.id));
      if (!matched) continue;
      if (def.id === "antigravity") {
        tasks.push(this.scheduleAutoAntigravityRefresh(cx));
      } else {
        tasks.push(this.refreshBuiltin(def.id, cx, { force: true }));
      }
    }

    for (const spec of this.customSpecs) {
      if (this.hiddenProviders[spec.id]) continue;
      const pattern = spec.liveMatch || spec.id;
      if (keys.some((k) => matchesLivePattern(k, pattern))) {
        tasks.push(this.refreshCustom(spec, cx, { force: true }));
      }
    }

    return Promise.allSettled(tasks);
  }

  refreshBuiltin(id, cx, { force = false, followup = false, background = false } = {}) {
    if (isChecking() || this.disposed) return Promise.resolve();
    const def = BUILTIN_PROVIDER_DEFS.find((d) => d.id === id);
    if (!def) return Promise.resolve();

    if (id === "antigravity" && force) {
      this.agyCliFailureCount = 0;
      this.agyCliBackoffUntil = 0;
      if (this.agyCooldownTask && !this.inflight.has(id)) {
        this.agyCooldownTask.cancel();
        this.agyCooldownTask = null;
      }
    }

    if (this.inflight.has(id)) {
      if (force && id !== "antigravity") this.pendingForce.add(id);
      return this.inflight.get(id);
    }

    const allowCliFallback =
      id === "antigravity"
        ? force
          ? true
          : !background && Date.now() >= this.agyCliBackoffUntil
        : true;

    this.loadingById.set(id, true);
    try {
      cx.notify();
    } catch (_) {}

    const promise = cx.spawn(async (asyncCx) => {
      try {
        const sleepFn = (ms) => asyncCx.sleep(ms);
        const group = await def.fetch({ force, sleepFn, allowCliFallback });
        if (this.disposed) return;

        if (group?.skipped) {
          return;
        }

        if (id === "antigravity") {
          if (group?.cliFailed) {
            this.agyCliFailureCount += 1;
            const idx = Math.min(this.agyCliFailureCount - 1, AGY_CLI_BACKOFF_MS.length - 1);
            this.agyCliBackoffUntil = Date.now() + AGY_CLI_BACKOFF_MS[idx];
          } else if (group?.available && (group.cards?.length ?? 0) > 0) {
            this.agyCliFailureCount = 0;
            this.agyCliBackoffUntil = 0;
          }
        }

        if (group && group.available) {
          const prev = this.groups.get(id);
          // Preserve previous warm cards if a transient/offline error returned 0 cards.
          if (
            !group.setupRequired &&
            !group.setupExpired &&
            group.error &&
            group.cards.length === 0 &&
            prev?.cards?.length > 0 &&
            (!force || id === "antigravity")
          ) {
            this.groups.set(id, { ...prev, error: group.error });
          } else {
            this.groups.set(id, group);
          }
          this.persistCache();

          if (group.viaMagpie) {
            this.scheduleMagpieFollowupIfNeeded(asyncCx, id, group, { force, followup });
          }
        } else {
          this.groups.delete(id);
          this.persistCache();
        }
      } catch (err) {
        if (id === "antigravity") {
          this.agyCliFailureCount += 1;
          const idx = Math.min(this.agyCliFailureCount - 1, AGY_CLI_BACKOFF_MS.length - 1);
          this.agyCliBackoffUntil = Date.now() + AGY_CLI_BACKOFF_MS[idx];
        }
        const prev = this.groups.get(id);
        if (prev) {
          this.groups.set(id, {
            ...prev,
            error: String(err?.message || err || `${def.title} refresh failed`),
          });
        }
      } finally {
        this.loadingById.set(id, false);
        this.inflight.delete(id);
        const rerunForce = this.pendingForce.has(id);
        this.pendingForce.delete(id);
        const needAgyTrailing = id === "antigravity" && this.agyPendingPostTurn;
        if (id === "antigravity") this.agyPendingPostTurn = false;

        if (!this.disposed) {
          asyncCx.notify();
          if (rerunForce) {
            this.refreshBuiltin(id, asyncCx, { force: true });
          } else if (needAgyTrailing) {
            this.scheduleAutoAntigravityRefresh(asyncCx);
          }
        }
      }
    });

    this.inflight.set(id, promise);
    return promise;
  }

  scheduleMagpieFollowupIfNeeded(asyncCx, id, group, { force = false, followup = false } = {}) {
    if (!asyncCx?.timer || followup || !id) return;
    const nowAfter = Date.now();
    let followupDelayMs = 0;

    if (force) {
      let guardedRemMs = 0;
      let anyFreshNow = false;
      for (const c of group.cards || []) {
        const readMs = c?.readAt ? Date.parse(c.readAt) : NaN;
        if (!Number.isFinite(readMs)) continue;
        const ageMs = nowAfter - readMs;
        if (ageMs <= 2_000) {
          anyFreshNow = true;
        } else if (ageMs < MAGPIE_MIN_REFRESH_WINDOW_MS) {
          guardedRemMs = Math.max(guardedRemMs, MAGPIE_MIN_REFRESH_WINDOW_MS - ageMs);
        }
      }
      if (guardedRemMs > 0) {
        followupDelayMs = Math.max(1_000, Math.round(guardedRemMs));
      } else if (!anyFreshNow) {
        followupDelayMs = 3_000;
      }
    } else if (group.needsFollowup) {
      followupDelayMs = 3_000;
    }

    if (followupDelayMs > 0) {
      const prevTask = this.followupTasks.get(id);
      if (prevTask) {
        try {
          prevTask.cancel();
        } catch (_) {}
      }
      const task = asyncCx.timer.after(followupDelayMs, (followCx) => {
        this.followupTasks.delete(id);
        this.refreshBuiltin(id, followCx, { force: true, followup: true });
      });
      this.followupTasks.set(id, task);
    }
  }

  refreshCustom(spec, cx, { force = false } = {}) {
    if (isChecking() || this.disposed || !spec?.id) return Promise.resolve();
    const id = String(spec.id);

    if (this.inflight.has(id)) {
      if (force) this.pendingForce.add(id);
      return this.inflight.get(id);
    }

    this.loadingById.set(id, true);
    try {
      cx.notify();
    } catch (_) {}

    const promise = cx.spawn(async (asyncCx) => {
      try {
        const sleepFn = (ms) => asyncCx.sleep(ms);
        const group = await fetchCustomProvider(spec, { sleepFn });
        if (this.disposed) return;

        if (group && group.available) {
          this.groups.set(id, group);
          this.persistCache();
        } else {
          this.groups.delete(id);
          this.persistCache();
        }
      } catch (err) {
        const prev = this.groups.get(id);
        if (prev) {
          this.groups.set(id, {
            ...prev,
            error: String(err?.message || err || "Custom provider failed"),
          });
        }
      } finally {
        this.loadingById.set(id, false);
        this.inflight.delete(id);
        const rerun = this.pendingForce.has(id);
        this.pendingForce.delete(id);
        if (!this.disposed) {
          asyncCx.notify();
          if (rerun) {
            this.refreshCustom(spec, asyncCx, { force: true });
          }
        }
      }
    });

    this.inflight.set(id, promise);
    return promise;
  }

  refreshStaleOnOpen(cx) {
    if (isChecking() || this.disposed) return;
    const now = Date.now();
    for (const def of BUILTIN_PROVIDER_DEFS) {
      if (this.hiddenProviders[def.id]) continue;
      const cur = this.groups.get(def.id);
      const staleMs = def.staleOpenMs || DEFAULT_STALE_OPEN_MS;
      if (!cur || now - (cur.fetchedAt || 0) > staleMs) {
        this.refreshBuiltin(def.id, cx);
      }
    }
    cx.spawn(async (asyncCx) => {
      const specs = await loadCustomProviderSpecs();
      this.customSpecs = specs;
      const activeCustomIds = new Set(specs.map((s) => s.id));
      for (const [id, g] of this.groups.entries()) {
        if (g?.isCustom && !activeCustomIds.has(id)) {
          this.groups.delete(id);
        }
      }
      for (const spec of specs) {
        if (this.hiddenProviders[spec.id]) continue;
        const cur = this.groups.get(spec.id);
        if (!cur || cur.setupRequired || now - (cur.fetchedAt || 0) > 20_000) {
          this.refreshCustom(spec, asyncCx);
        }
      }
    });
  }

  // Hidden providers are never read or fetched; their last card stays cached so the filter can show them.
  refresh(cx, { force = false, background = false } = {}) {
    if (isChecking() || this.disposed) return Promise.resolve();
    return cx.spawn(async (asyncCx) => {
      const specs = await loadCustomProviderSpecs();
      this.customSpecs = specs;
      const activeCustomIds = new Set(specs.map((s) => s.id));
      for (const [id, g] of this.groups.entries()) {
        if (g?.isCustom && !activeCustomIds.has(id)) {
          this.groups.delete(id);
        }
      }

      const tasks = [];
      for (const def of BUILTIN_PROVIDER_DEFS) {
        if (this.hiddenProviders[def.id]) continue;
        tasks.push(this.refreshBuiltin(def.id, asyncCx, { force, background }));
      }
      for (const spec of specs) {
        if (this.hiddenProviders[spec.id]) continue;
        tasks.push(this.refreshCustom(spec, asyncCx, { force }));
      }
      await Promise.allSettled(tasks);
    });
  }

  latestTimestamp() {
    let newest = 0;
    for (const g of this.sortedAvailableGroups()) {
      if (!this.isGroupShown(g)) continue;
      const ts = sectionTimestamp(this.visibleCards(g), g.fetchedAt);
      if (ts > newest) newest = ts;
    }
    return newest;
  }

  handleProviderAction(group, action, cx) {
    if (!action || typeof action !== "object") return;
    const actionKey = `${group.id}:${action.id || action.label}`;

    if (action.kind === "url" && /^https?:\/\//i.test(String(action.url || ""))) {
      try {
        cx.open_url(String(action.url));
      } catch (_) {}
      return;
    }

    if (action.kind === "copy" && typeof action.text === "string") {
      try {
        cx?.write_to_clipboard?.(action.text);
      } catch (_) {}
      if (!isChecking() && cx?.spawn && os.platform() === "darwin") {
        cx.spawn(async () => {
          try {
            await herdr.exec(
              "/bin/sh",
              ["-c", 'printf "%s" "$1" | /usr/bin/pbcopy', "--", action.text],
              { timeout: 4_000 },
            );
          } catch (_) {}
        });
      }
      this.copiedActionKey = actionKey;
      if (action.hint) {
        this.actionHints.set(group.id, { text: String(action.hint), warn: false });
      }
      if (this.copiedTask) this.copiedTask.cancel();
      if (cx?.timer) {
        this.copiedTask = cx.timer.after(1_500, (tCx) => {
          this.copiedTask = null;
          this.copiedActionKey = null;
          tCx.notify();
        });
      }
      cx.notify();
      return;
    }

    if (action.kind === "paste_token_file" && !isChecking()) {
      let syncClip = "";
      try {
        syncClip = cx?.read_from_clipboard?.() || "";
      } catch (_) {}

      cx.spawn(async (asyncCx) => {
        let clip = syncClip;
        if (!clip && os.platform() === "darwin") {
          try {
            const pbp = await herdr.exec("/usr/bin/pbpaste", [], { timeout: 4_000 });
            if (pbp.code === 0) clip = String(pbp.stdout ?? "");
          } catch (_) {}
        }

        const dataDir = resolveDataDir();
        const tmpPath = `${dataDir}/.paste-input-${++pasteTempSeq}.tmp`;
        try {
          await fs.mkdir(dataDir, { recursive: true });
          await herdr.writeTextFile(tmpPath, "", null);
          await herdr.exec("/bin/chmod", ["600", tmpPath], { timeout: 3_000 });
          await herdr.writeTextFile(tmpPath, String(clip ?? ""), "");
          await herdr.exec("/bin/chmod", ["600", tmpPath], { timeout: 3_000 });

          const cmd = expandPathVars(String(action.command || ""));
          const baseArgs = Array.isArray(action.args)
            ? action.args.map((a) => expandPathVars(String(a ?? "")))
            : [];
          const res = await herdr.exec(cmd, [...baseArgs, tmpPath], { timeout: 10_000 });
          const parsed = safeJsonParse(res.stdout, null);

          if (res.code !== 0 || parsed?.ok === false) {
            const reason =
              parsed?.error ||
              String(res.stderr ?? "").trim() ||
              "Failed to validate pasted token.";
            this.actionHints.set(group.id, { text: String(reason), warn: true });
            asyncCx.notify();
            return;
          }

          this.actionHints.delete(group.id);
          this.expandedActionGroup.delete(group.id);
          asyncCx.notify();

          const spec = this.customSpecs.find((s) => s.id === group.id);
          if (spec) {
            this.refreshCustom(spec, asyncCx, { force: true });
          }
        } catch (err) {
          this.actionHints.set(group.id, {
            text: String(err?.message || err || "Failed to apply pasted token."),
            warn: true,
          });
          asyncCx.notify();
        } finally {
          try {
            await fs.unlink(tmpPath);
          } catch (_) {}
        }
      });
    }
  }

  renderRow(row, idxKey, t) {
    const hasPct = row?.pct !== null && row?.pct !== undefined && Number.isFinite(Number(row.pct));
    const resetLabel = formatReset(row?.resetsAt);
    const subLabel = row?.subText || resetLabel;
    const rightText = typeof row?.rightText === "string" ? row.rightText.trim() : "";

    if (!hasPct) {
      return h_flex()
        .id(`row-${idxKey}`)
        .w_full()
        .flex_none()
        .items_center()
        .justify_between()
        .gap(6)
        .min_w(0)
        .child(
          div()
            .min_w(0)
            .flex_1()
            .truncate()
            .text_size(11)
            .text_color(t.muted)
            .child(String(row?.label ?? "")),
        )
        .child(
          h_flex()
            .items_center()
            .gap(6)
            .flex_none()
            .when(Boolean(subLabel), (el) =>
              el.child(div().text_size(10).text_color(t.dim).child(subLabel)),
            )
            .when(Boolean(rightText), (el) =>
              el.child(
                div()
                  .text_size(10.5)
                  .font_weight(500)
                  .text_color(t.foreground)
                  .child(rightText),
              ),
            ),
        );
    }

    const pct = Math.max(0, Math.min(100, Number(row.pct)));
    const roundedPct = Math.round(pct);
    const barPct = pct <= 0 ? 0 : Math.max(2, roundedPct);
    const isCritical = pct <= 15;
    const isWarn = !isCritical && pct <= 35;
    const barColor = isCritical ? t.blocked : isWarn ? t.working : t.done;
    const pctColor = isCritical ? t.blocked : isWarn ? t.working : t.foreground;

    return v_flex()
      .id(`row-${idxKey}`)
      .w_full()
      .flex_none()
      .gap(3)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(6)
          .min_w(0)
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(11)
              .text_color(t.muted)
              .child(String(row?.label ?? "")),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .flex_none()
              .when(Boolean(subLabel), (el) =>
                el.child(div().text_size(10).text_color(t.dim).child(subLabel)),
              )
              .when(Boolean(rightText), (el) =>
                el.child(
                  div()
                    .text_size(10.5)
                    .font_weight(500)
                    .text_color(t.foreground)
                    .child(rightText),
                ),
              )
              .child(
                div()
                  .min_w(28)
                  .text_right()
                  .text_size(11)
                  .font_weight(600)
                  .text_color(pctColor)
                  .child(`${roundedPct}%`),
              ),
          ),
      )
      .child(
        div()
          .w_full()
          .h(4)
          .rounded(2)
          .bg(t.chrome)
          .overflow_hidden()
          .child(div().h_full().rounded(2).w(`${barPct}%`).bg(barColor)),
      );
  }

  renderCardItem(card, keyPrefix, t, { isDragged = false } = {}) {
    const badge = String(card?.badge || "Active");
    const isHighlightPlan = /ultra|max|pro\b/i.test(badge);
    const titleLabel = String(card?.title || "Account").trim() || "Account";
    const rows = Array.isArray(card?.rows) ? card.rows : [];
    const pills = Array.isArray(card?.pills) ? card.pills : [];

    const activeSeat = this.live?.getActiveForMatch(
      card?.liveMatch || card?.provider,
      card?.accountUser || null,
    );
    const activeHex = activeSeat
      ? activeSeat.isQuiet
        ? validGpuiColor(t.working, "#d99b26")
        : activeSeat.color
      : null;
    const recentSpeed = !activeSeat
      ? this.live?.getRecentSpeedForMatch(
          card?.liveMatch || card?.provider,
          card?.accountUser || null,
        )
      : null;

    return v_flex()
      .id(keyPrefix)
      .w_full()
      .flex_none()
      .p(9)
      .gap(7)
      .rounded(8)
      .border(1)
      .border_color(isDragged ? t.accent : activeHex ? hexAlpha(activeHex, 0.78) : t.border)
      .bg(activeHex ? hexAlpha(activeHex, 0.08) : t.raised)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(6)
          .min_w(0)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .font_weight(500)
              .text_color(t.foreground)
              .child(titleLabel),
          )
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .flex_none()
              .when(Boolean(activeHex), (el) =>
                el.child(
                  h_flex()
                    .items_center()
                    .gap(4)
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(hexAlpha(activeHex, 0.18))
                    .child(
                      div()
                        .id(`${keyPrefix}-inuse-dot`)
                        .size(5)
                        .rounded_full()
                        .bg(activeHex)
                        .when(!activeSeat?.isQuiet, (dot) =>
                          dot.loop("opacity", {
                            from: 0.32,
                            to: 1.0,
                            period: 1000,
                            easing: "ease-in-out",
                          }),
                        ),
                    )
                    .child(
                      div()
                        .text_size(10)
                        .font_weight(600)
                        .text_color(activeHex)
                        .child(
                          activeSeat?.tps > 0
                            ? `${activeSeat.tpsApprox ? "~" : ""}${activeSeat.tps} t/s`
                            : "In Use",
                        ),
                    ),
                ),
              )
              .when(Boolean(!activeHex && recentSpeed?.tps > 0), (el) =>
                el.child(
                  div()
                    .flex_none()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .border(1)
                    .border_color(t.border)
                    .bg(t.surface)
                    .text_size(10)
                    .font_weight(500)
                    .text_color(t.muted)
                    .child(`${recentSpeed.approx ? "~" : ""}${recentSpeed.tps} t/s`),
                ),
              )
              .child(
                div()
                  .flex_none()
                  .px(6)
                  .py(1)
                  .rounded(4)
                  .bg(isHighlightPlan ? t.selected : t.surface)
                  .text_size(10.5)
                  .font_weight(500)
                  .text_color(isHighlightPlan ? t.accent : t.muted)
                  .child(badge),
              ),
          ),
      )
      .when(rows.length === 0, (el) =>
        el.child(div().flex_none().text_size(11).text_color(t.dim).child("No active quota windows")),
      )
      .children(rows.map((r, i) => this.renderRow(r, `${keyPrefix}-${i}`, t)))
      .when(pills.length > 0, (el) =>
        el.child(
          h_flex()
            .id(`${keyPrefix}-pills`)
            .w_full()
            .flex_none()
            .pt(5)
            .border_t(1)
            .border_color(t.border)
            .items_center()
            .justify_between()
            .gap(6)
            .child(
              div()
                .flex_none()
                .text_size(10)
                .text_color(t.dim)
                .child(card.pillsLabel || "Channels"),
            )
            .child(
              h_flex()
                .items_center()
                .justify_end()
                .flex_wrap()
                .gap(4)
                .children(
                  pills.map((pill, idx) => {
                    const pAct = this.live?.getActiveForMatch(pill.liveMatch || pill.id);
                    const pHex = pAct
                      ? pAct.isQuiet
                        ? validGpuiColor(t.working, "#d99b26")
                        : pAct.color
                      : null;
                    const pillText =
                      pAct?.tps > 0
                        ? `${pill.label} · ${pAct.tpsApprox ? "~" : ""}${pAct.tps}t/s`
                        : pill.subText
                          ? `${pill.label} · ${pill.subText}`
                          : pill.label;

                    return h_flex()
                      .id(`${keyPrefix}-pill-${idx}`)
                      .h(19)
                      .px(6)
                      .gap(4)
                      .flex_none()
                      .items_center()
                      .rounded(4)
                      .border(1)
                      .border_color(pHex ? hexAlpha(pHex, 0.78) : t.border)
                      .bg(pHex ? hexAlpha(pHex, 0.16) : t.surface)
                      .child(
                        div()
                          .id(`${keyPrefix}-pill-dot-${idx}`)
                          .size(5)
                          .rounded_full()
                          .flex_none()
                          .bg(pHex || t.dim)
                          .when(Boolean(pHex && !pAct?.isQuiet), (dot) =>
                            dot.loop("opacity", {
                              from: 0.3,
                              to: 1.0,
                              period: 1000,
                              easing: "ease-in-out",
                            }),
                          ),
                      )
                      .child(
                        div()
                          .text_size(10)
                          .font_weight(pHex ? 600 : 500)
                          .text_color(pHex ? pHex : t.muted)
                          .child(pillText),
                      );
                  }),
                ),
            ),
        ),
      );
  }

  renderActionDrawer(group, t, stop) {
    const isExpired = Boolean(group.setupExpired);
    const doneHex = validGpuiColor(t.done, "#3fb950");
    const setupPills = Array.isArray(group.setupPills) ? group.setupPills : [];
    const actions = Array.isArray(group.actions) ? group.actions : [];
    const hint = this.actionHints.get(group.id);

    return v_flex()
      .id(`actions-drawer-${group.id}`)
      .w_full()
      .flex_none()
      .p(9)
      .gap(7)
      .rounded(8)
      .border(1)
      .border_color(isExpired ? t.blocked : t.border)
      .bg(t.raised)
      .when(Boolean(group.setupMessage), (el) =>
        el.child(
          div()
            .w_full()
            .flex_none()
            .text_size(11)
            .text_color(isExpired ? t.blocked : t.muted)
            .child(group.setupMessage),
        ),
      )
      .when(setupPills.length > 0, (el) =>
        el.child(
          h_flex()
            .w_full()
            .flex_none()
            .items_center()
            .gap(5)
            .children(
              setupPills.map((ch, idx) => {
                const act = this.live?.getActiveForMatch(ch.liveMatch || ch.id);
                const actHex = act
                  ? act.isQuiet
                    ? validGpuiColor(t.working, "#d99b26")
                    : act.color
                  : null;
                return h_flex()
                  .id(`${group.id}-setup-pill-${idx}`)
                  .h(20)
                  .px(6)
                  .gap(4)
                  .items_center()
                  .rounded(5)
                  .border(1)
                  .border_color(actHex ? hexAlpha(actHex, 0.72) : t.border)
                  .bg(actHex ? hexAlpha(actHex, 0.14) : t.surface)
                  .child(
                    div()
                      .id(`${group.id}-setup-dot-${idx}`)
                      .size(5)
                      .rounded_full()
                      .flex_none()
                      .bg(actHex || t.dim)
                      .when(Boolean(actHex && !act?.isQuiet), (dot) =>
                        dot.loop("opacity", {
                          from: 0.3,
                          to: 1.0,
                          period: 1000,
                          easing: "ease-in-out",
                        }),
                      ),
                  )
                  .child(
                    div()
                      .text_size(10)
                      .font_weight(actHex ? 600 : 400)
                      .text_color(actHex ? t.foreground : t.muted)
                      .child(actHex ? `${ch.label} · In Use` : ch.label),
                  );
              }),
            ),
        ),
      )
      .when(actions.length > 0, (el) =>
        el.child(
          h_flex()
            .w_full()
            .flex_none()
            .items_center()
            .flex_wrap()
            .gap(6)
            .children(
              actions.map((act, idx) => {
                const actKey = `${group.id}:${act.id || act.label}`;
                const isCopied = this.copiedActionKey === actKey;
                const isPrimary = Boolean(act.primary);
                const isSubtle = Boolean(act.subtle);
                return h_flex()
                  .id(`${group.id}-act-${idx}`)
                  .h(23)
                  .px(isSubtle ? 7 : 8)
                  .items_center()
                  .justify_center()
                  .rounded(5)
                  .when(!isSubtle, (b) =>
                    b
                      .border(1)
                      .border_color(isCopied ? doneHex : isPrimary ? t.accent : t.border)
                      .bg(
                        isCopied
                          ? hexAlpha(doneHex, 0.15)
                          : isPrimary
                            ? t.selected
                            : t.surface,
                      ),
                  )
                  .text_size(isSubtle ? 10.5 : 11)
                  .font_weight(isPrimary ? 600 : 500)
                  .text_color(
                    isCopied
                      ? doneHex
                      : isPrimary
                        ? t.accent
                        : isSubtle
                          ? t.dim
                          : t.foreground,
                  )
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.handleProviderAction(group, act, cx))
                  .child(isCopied ? act.copiedLabel || "✓ Copied!" : String(act.label || "Action"));
              }),
            ),
        ),
      )
      .when(Boolean(hint?.text), (el) =>
        el.child(
          div()
            .w_full()
            .flex_none()
            .px(7)
            .py(5)
            .rounded(5)
            .bg(t.surface)
            .text_size(10.5)
            .text_color(hint?.warn ? t.working : t.muted)
            .child(hint.text),
        ),
      );
  }

  renderGroupSection(
    group,
    t,
    stop,
    { canReorder = false, positioned = false, slotTop = 0, slotHeight = 0, totalH = 0, zoom = 1 } = {},
  ) {
    if (!group || !group.available || !this.isGroupShown(group)) return null;
    const cards = this.visibleCards(group);
    const hasCards = cards.length > 0;
    const loading = this.isProviderLoading(group.id);
    const hasActions = Array.isArray(group.actions) && group.actions.length > 0;
    const isExpanded = this.expandedActionGroup.has(group.id);
    const showActionDrawer =
      hasActions && (group.setupRequired || isExpanded || (hasCards && group.setupExpired));

    const ageLabel = formatRelativeAge(sectionTimestamp(cards, group.fetchedAt));
    const baseSub = String(group.subtitle || "").trim();
    const rightStatus =
      hasCards && ageLabel
        ? baseSub
          ? `${baseSub} · ${ageLabel}`
          : ageLabel
        : baseSub || (hasCards ? ageLabel : "");

    const isSectionDragging = Boolean(this.dragState?.scope === "section" && this.dragState.dragging);
    const isDraggingThis = isSectionDragging && this.dragState.id === group.id;

    return v_flex()
      .id(`section-${group.id}`)
      .w_full()
      .flex_none()
      .gap(6)
      .when(positioned, (el) =>
        el
          .absolute()
          .left(0)
          .right(0)
          .when(isDraggingThis, (d) =>
            d
              .top(this.dragState.dragTop)
              .spring("top", { response: 40, damping: 1.0 })
              .rounded(8)
              .bg(hexAlpha(t.popover, 0.96))
              .shadow_lg(),
          )
          .when(!isDraggingThis, (d) =>
            d.top(slotTop).spring("top", { response: 220, damping: 0.92 }),
          ),
      )
      .on_size_change((size, cx) => {
        if (this.dragState?.scope === "section" && this.dragState.dragging) return;
        const h = Number(size?.height) || 0;
        if (h > 0 && Math.abs((this.sectionHeights.get(group.id) || 0) - h) >= 0.5) {
          this.sectionHeights.set(group.id, h);
          cx.notify();
        }
      })
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (!canReorder || !positioned) return;
        const h = slotHeight || e?.bounds?.height || 0;
        const scale = e?.bounds?.height > 0 && h > 0 ? e.bounds.height / h : zoom;
        this.dragState = {
          scope: "section",
          id: group.id,
          startPointerY: e?.position?.y ?? 0,
          startSlotY: slotTop,
          dragTop: slotTop,
          dragH: h,
          totalH,
          scale,
          dragging: false,
          moved: false,
        };
        cx.notify();
      })
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .px(2)
          .when(canReorder, (el) =>
            el
              .py(2)
              .rounded(5)
              .hover((s) => s.bg(hexAlpha(t.hover, 0.55)))
              .when(isDraggingThis, (h) => h.cursor_grabbing())
              .when(!isDraggingThis, (h) => h.cursor_grab()),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .when(canReorder, (el) =>
                el.child(
                  svg("mods/usage-meter/providers/grip.svg")
                    .size(10)
                    .flex_none()
                    .text_color(isDraggingThis ? t.accent : t.dim),
                ),
              )
              .child(renderGroupIcon(group.icon, t))
              .child(
                div()
                  .text_size(12)
                  .font_weight(600)
                  .text_color(t.foreground)
                  .child(group.title || group.id),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                loading
                  ? h_flex()
                      .items_center()
                      .gap(4)
                      .child(
                        svg("mods/workspace-chrome/spinner.svg")
                          .size(10)
                          .flex_none()
                          .text_color(t.accent)
                          .spin(900),
                      )
                      .child(div().text_size(10.5).text_color(t.muted).child("syncing…"))
                  : div()
                      .text_size(10.5)
                      .text_color(group.setupExpired ? t.blocked : t.dim)
                      .child(rightStatus),
              )
              .when(Boolean(hasCards && hasActions && group.collapsibleActionsLabel), (el) =>
                el.child(
                  div()
                    .id(`toggle-actions-${group.id}`)
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .border(1)
                    .border_color(isExpanded ? t.accent : t.border)
                    .bg(isExpanded ? t.selected : t.surface)
                    .text_size(10)
                    .text_color(isExpanded ? t.accent : t.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => {
                      if (this.expandedActionGroup.has(group.id)) {
                        this.expandedActionGroup.delete(group.id);
                      } else {
                        this.expandedActionGroup.add(group.id);
                      }
                      this.actionHints.delete(group.id);
                      cx.notify();
                    })
                    .child(group.collapsibleActionsLabel),
                ),
              ),
          ),
      )
      .when(showActionDrawer, (el) => el.child(this.renderActionDrawer(group, t, stop)))
      .when(Boolean(group.error) && !group.setupExpired, (el) =>
        el.child(
          div()
            .w_full()
            .flex_none()
            .px(8)
            .py(6)
            .rounded(6)
            .border(1)
            .border_color(t.blocked)
            .bg(t.surface)
            .text_size(11)
            .text_color(t.blocked)
            .child(group.error),
        ),
      )
      .children(
        cards.map((c, idx) =>
          this.renderCardItem(c, `${group.id}-${idx}`, t, { isDragged: isDraggingThis }),
        ),
      );
  }

  renderFilterBar(availableGroups, t, stop, zoom = 1) {
    if (!this.showFilters) return null;

    const canReorder = availableGroups.length > 1;
    const shownCount = availableGroups.filter((g) => this.isGroupShown(g)).length;
    const { tops: slotTops, heights: slotHeights, totalH: totalFilterH } = computeSlotLayout(
      availableGroups.map((g) => g.id),
      (id) => this.filterEntryHeight(availableGroups.find((g) => g.id === id)),
      FILTER_ROW_GAP,
    );
    const isFilterDragging = Boolean(this.dragState?.scope === "filter" && this.dragState.dragging);
    const draggedId = isFilterDragging ? this.dragState.id : null;
    const draggedIdx = draggedId ? availableGroups.findIndex((g) => g.id === draggedId) : -1;

    const indexed = availableGroups.map((g, idx) => ({ g, idx }));
    const orderedEntries = draggedId
      ? [
          ...indexed.filter((item) => item.g.id !== draggedId),
          ...indexed.filter((item) => item.g.id === draggedId),
        ]
      : indexed;

    const renderFilterRow = ({ g, idx }) => {
      const visible = !this.hiddenProviders[g.id];
      const isFirst = idx === 0;
      const isLast = idx === availableGroups.length - 1;
      const isDraggingThis = isFilterDragging && g.id === draggedId;
      const slotTop = slotTops.get(g.id) ?? 0;
      const entryH = slotHeights.get(g.id) || FILTER_ROW_H;
      const accounts = this.filterAccounts(g);

      const providerRow = h_flex()
        .id(`filter-row-${g.id}`)
        .w_full()
        .h(FILTER_ROW_H)
        .flex_none()
        .px(7)
        .gap(6)
        .items_center()
        .justify_between()
        .rounded(5)
        .border(1)
        .border_color(isDraggingThis ? t.accent : visible ? hexAlpha(t.accent, 0.55) : t.border)
        .bg(visible ? t.selected : t.surface)
        .hover((s) => s.bg(t.hover))
        .when(isDraggingThis, (el) => el.cursor_grabbing())
        .when(!isDraggingThis, (el) => el.cursor_pointer())
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          const scale =
            e?.bounds?.height > 0 ? e.bounds.height / FILTER_ROW_H : zoom;
          this.dragState = {
            scope: canReorder ? "filter" : "filter-click",
            id: g.id,
            startPointerY: e?.position?.y ?? 0,
            startSlotY: slotTop,
            dragTop: slotTop,
            dragH: entryH,
            totalH: totalFilterH,
            scale,
            dragging: false,
            moved: false,
          };
          cx.notify();
        })
        .child(
          h_flex()
            .min_w(0)
            .flex_1()
            .items_center()
            .gap(5)
            .when(canReorder, (el) =>
              el.child(
                svg("mods/usage-meter/providers/grip.svg")
                  .size(9.5)
                  .flex_none()
                  .text_color(isDraggingThis ? t.accent : t.dim),
              ),
            )
            .child(
              div()
                .size(5)
                .rounded_full()
                .flex_none()
                .bg(visible ? t.accent : t.dim),
            )
            .child(renderGroupIcon(g.icon, t))
            .child(
              div()
                .min_w(0)
                .flex_1()
                .truncate()
                .text_size(10.5)
                .font_weight(visible ? 600 : 400)
                .text_color(visible ? t.foreground : t.dim)
                .child(g.title || g.id),
            ),
        )
        .when(canReorder, (el) =>
          el.child(
            h_flex()
              .items_center()
              .gap(2)
              .flex_none()
              .child(
                h_flex()
                  .id(`filter-up-${g.id}`)
                  .size(18)
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .text_size(10)
                  .text_color(isFirst ? hexAlpha(t.dim, 0.45) : t.muted)
                  .when(!isFirst, (b) =>
                    b.cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground)),
                  )
                  .on_mouse_down("left", stop)
                  .on_mouse_up("left", stop)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    if (!isFirst) this.moveProviderBy(g.id, -1, cx);
                  })
                  .child("↑"),
              )
              .child(
                h_flex()
                  .id(`filter-down-${g.id}`)
                  .size(18)
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .text_size(10)
                  .text_color(isLast ? hexAlpha(t.dim, 0.45) : t.muted)
                  .when(!isLast, (b) =>
                    b.cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground)),
                  )
                  .on_mouse_down("left", stop)
                  .on_mouse_up("left", stop)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    if (!isLast) this.moveProviderBy(g.id, 1, cx);
                  })
                  .child("↓"),
              ),
          ),
        );

      const renderAccountRow = ({ key, hidden }) => {
        const shown = visible && !hidden;
        return h_flex()
          .id(`filter-acct-${g.id}-${key}`)
          .w_full()
          .h(FILTER_ACCOUNT_H)
          .flex_none()
          .pl(canReorder ? 22 : 12)
          .pr(7)
          .gap(6)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", stop)
          .on_mouse_up("left", stop)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.toggleAccountVisibility(g.id, key, cx);
          })
          .child(
            div()
              .size(9)
              .rounded(2)
              .flex_none()
              .border(1)
              .border_color(hidden ? t.dim : t.accent)
              .when(!hidden, (el) => el.bg(t.accent)),
          )
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(10)
              .text_color(shown ? t.muted : t.dim)
              .when(hidden, (el) => el.line_through())
              .child(key),
          )
          .when(hidden, (el) =>
            el.child(div().flex_none().text_size(9.5).text_color(t.dim).child("hidden")),
          );
      };

      return v_flex()
        .id(`filter-entry-${g.id}`)
        .absolute()
        .left(0)
        .right(0)
        .h(entryH)
        .gap(FILTER_ACCOUNT_GAP)
        .when(isDraggingThis, (el) =>
          el
            .top(this.dragState.dragTop)
            .spring("top", { response: 35, damping: 1.0 })
            .rounded(5)
            .bg(t.raised)
            .shadow_md(),
        )
        .when(!isDraggingThis, (el) =>
          el.top(slotTop).spring("top", { response: 190, damping: 0.92 }),
        )
        .child(providerRow)
        .children(accounts.map(renderAccountRow));
    };

    return v_flex()
      .id("usage-filter-bar")
      .w_full()
      .flex_none()
      .px(12)
      .py(8)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .bg(t.raised)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(6)
          .child(
            div()
              .text_size(10.5)
              .font_weight(500)
              .text_color(t.muted)
              .child(canReorder ? "Providers · drag or ↑↓" : "Visible Providers (auto-detected)"),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .when(this.providerOrder.length > 0, (el) =>
                el.child(
                  div()
                    .id("usage-order-reset")
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .border(1)
                    .border_color(t.border)
                    .bg(t.surface)
                    .text_size(9.5)
                    .text_color(t.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => this.resetProviderOrder(cx))
                    .child("Reset"),
                ),
              )
              .child(
                div()
                  .text_size(10)
                  .text_color(t.dim)
                  .child(`${shownCount}/${availableGroups.length} shown`),
              ),
          ),
      )
      .child(
        availableGroups.length === 0
          ? div()
              .text_size(10.5)
              .text_color(t.dim)
              .child("No configured agent subscriptions detected yet.")
          : div()
              .w_full()
              .when(totalFilterH > 190, (el) => el.max_h(190).overflow_y_scroll())
              .child(
                div()
                  .id("usage-filter-list")
                  .relative()
                  .w_full()
                  .h(totalFilterH)
                  .when(isFilterDragging && draggedIdx >= 0, (el) =>
                    el.child(
                      div()
                        .id("filter-drop-placeholder")
                        .absolute()
                        .left(0)
                        .right(0)
                        .top(slotTops.get(draggedId) ?? 0)
                        .h(slotHeights.get(draggedId) || FILTER_ROW_H)
                        .rounded(5)
                        .border(1)
                        .border_color(hexAlpha(t.accent, 0.4))
                        .bg(hexAlpha(t.accent, 0.08))
                        .spring("top", { response: 180, damping: 0.92 }),
                    ),
                  )
                  .children(orderedEntries.map((entry) => renderFilterRow(entry))),
              ),
      );
  }

  renderCard(t) {
    const stop = (_e, cx) => cx.stop_propagation();
    const zoom = Math.max(0.5, Number(herdr.settings()?.zoom) || 1);
    let rawVh = 760;
    try {
      rawVh = globalThis.window.viewport_size()?.height || 760;
    } catch (_) {}
    const vh = rawVh / zoom;

    const availableGroups = this.sortedAvailableGroups();
    const visibleGroups = availableGroups.filter((g) => this.isGroupShown(g));
    const hiddenCount =
      availableGroups.filter((g) => this.hiddenProviders[g.id]).length +
      this.hiddenAccountCount(availableGroups);
    const canReorder = visibleGroups.length > 1;
    const allMeasured =
      visibleGroups.length > 0 &&
      visibleGroups.every((g) => (this.sectionHeights.get(g.id) || 0) > 0);

    let sectionsEl = null;
    if (visibleGroups.length > 0) {
      if (!allMeasured) {
        sectionsEl = v_flex()
          .id("usage-sections-stage")
          .w_full()
          .flex_none()
          .gap(SECTION_GAP)
          .children(
            visibleGroups.map((g) =>
              this.renderGroupSection(g, t, stop, { canReorder, positioned: false, zoom }),
            ),
          );
      } else {
        const visibleIds = visibleGroups.map((g) => g.id);
        const { tops, heights, totalH } = computeSlotLayout(
          visibleIds,
          (id) => this.sectionHeights.get(id) || 0,
          SECTION_GAP,
        );
        const isSectionDragging = Boolean(
          this.dragState?.scope === "section" && this.dragState.dragging,
        );
        const draggedId = isSectionDragging ? this.dragState.id : null;
        const paintGroups = draggedId
          ? [
              ...visibleGroups.filter((g) => g.id !== draggedId),
              ...visibleGroups.filter((g) => g.id === draggedId),
            ]
          : visibleGroups;

        sectionsEl = div()
          .id("usage-sections-stage")
          .relative()
          .w_full()
          .flex_none()
          .h(totalH)
          .when(isSectionDragging && draggedId && tops.has(draggedId), (el) =>
            el.child(
              div()
                .id("section-drop-placeholder")
                .absolute()
                .left(0)
                .right(0)
                .top(tops.get(draggedId) ?? 0)
                .h(heights.get(draggedId) || 60)
                .rounded(8)
                .border(1)
                .border_color(hexAlpha(t.accent, 0.4))
                .bg(hexAlpha(t.accent, 0.06))
                .spring("top", { response: 200, damping: 0.92 }),
            ),
          )
          .children(
            paintGroups.map((g) =>
              this.renderGroupSection(g, t, stop, {
                canReorder,
                positioned: true,
                slotTop: tops.get(g.id) ?? 0,
                slotHeight: heights.get(g.id) || 0,
                totalH,
                zoom,
              }),
            ),
          );
      }
    }

    const filterH = this.showFilters
      ? Math.min(
          240,
          44 +
            (availableGroups.length > 0
              ? availableGroups.reduce((sum, g) => sum + this.filterEntryHeight(g) + FILTER_ROW_GAP, 0)
              : FILTER_ROW_H + FILTER_ROW_GAP),
        )
      : 0;
    const bodyMaxH = Math.max(200, Math.min(540, Math.floor(vh - 96 - filterH)));
    const cardMaxH = bodyMaxH + filterH + 44;

    const btnBusy = this.fastLoading;
    const agyWarmSync = !btnBusy && this.isProviderLoading("antigravity");
    const latestRel = formatRelativeAge(this.latestTimestamp());
    const statusText = agyWarmSync
      ? "agy syncing…"
      : latestRel
        ? `Updated ${latestRel}`
        : btnBusy
          ? "Discovering…"
          : "";

    const filterActive = this.showFilters || hiddenCount > 0;

    return v_flex()
      .id("usage-card")
      .w(356)
      .max_h(cardMaxH)
      .min_h(0)
      .rounded(10)
      .border(1)
      .border_color(t.border)
      .bg(t.popover)
      .shadow_lg()
      .overflow_hidden()
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .bg(t.surface)
          .child(
            div()
              .text_size(12.5)
              .font_weight(600)
              .text_color(t.foreground)
              .child("Usage & Quotas"),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .when(Boolean(statusText), (el) =>
                el.child(div().text_size(11).text_color(t.dim).child(statusText)),
              )
              .child(
                h_flex()
                  .id("usage-filter-btn")
                  .h(22)
                  .px(6)
                  .gap(4)
                  .items_center()
                  .rounded(5)
                  .border(1)
                  .border_color(filterActive ? hexAlpha(t.accent, 0.7) : t.border)
                  .bg(filterActive ? t.selected : t.raised)
                  .text_size(10.5)
                  .text_color(filterActive ? t.accent : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    this.showFilters = !this.showFilters;
                    cx.notify();
                  })
                  .child(
                    svg("mods/usage-meter/providers/settings.svg")
                      .size(11)
                      .flex_none()
                      .text_color(filterActive ? t.accent : t.muted),
                  )
                  .when(hiddenCount > 0, (el) => el.child(`+${hiddenCount}`)),
              )
              .child(
                h_flex()
                  .id("usage-refresh")
                  .h(22)
                  .px(7)
                  .gap(4)
                  .items_center()
                  .rounded(5)
                  .border(1)
                  .border_color(t.border)
                  .bg(t.raised)
                  .text_size(11)
                  .text_color(btnBusy ? t.foreground : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.refresh(cx, { force: true }))
                  .child(
                    btnBusy
                      ? svg("mods/workspace-chrome/spinner.svg")
                          .size(11)
                          .flex_none()
                          .text_color(t.accent)
                          .spin(900)
                      : svg("mods/usage-meter/refresh.svg").size(11).flex_none(),
                  )
                  .child(btnBusy ? "Syncing" : "Refresh"),
              ),
          ),
      )
      .when(this.showFilters, (el) => el.child(this.renderFilterBar(availableGroups, t, stop, zoom)))
      .child(
        v_flex()
          .relative()
          .w_full()
          .min_h(0)
          .flex_shrink(1)
          .child(
            v_flex()
              .id("usage-card-body")
              .w_full()
              .max_h(bodyMaxH)
              .min_h(0)
              .flex_shrink(1)
              .overflow_y_scroll()
              .track_scroll(this.cardScroll)
              .child(
                v_flex()
                  .id("usage-card-content")
                  .w_full()
                  .flex_none()
                  .pl(10)
                  .pr(14)
                  .pt(10)
                  .pb(12)
                  .gap(10)
                  .child(this.live.renderStageSection(t))
                  .when(Boolean(this.error), (el) =>
                    el.child(
                      div()
                        .w_full()
                        .flex_none()
                        .px(8)
                        .py(6)
                        .rounded(6)
                        .border(1)
                        .border_color(t.blocked)
                        .bg(t.surface)
                        .text_size(11)
                        .text_color(t.blocked)
                        .child(this.error),
                    ),
                  )
                  .when(!sectionsEl && !this.loading, (el) =>
                    el.child(
                      div()
                        .w_full()
                        .flex_none()
                        .px(10)
                        .py(12)
                        .rounded(8)
                        .border(1)
                        .border_color(t.border)
                        .bg(t.raised)
                        .text_size(11)
                        .text_color(t.dim)
                        .child(
                          availableGroups.length > 0
                            ? "All detected providers are hidden in filter settings."
                            : "No agent subscriptions detected yet. Install Antigravity, Claude Code, Codex, Gemini CLI, Kiro, Grok, or configure custom-providers.json.",
                        ),
                    ),
                  )
                  .when(Boolean(sectionsEl), (el) => el.child(sectionsEl)),
              ),
          )
          .child(Scrollbar.vertical("usage-card-body").mode("always").absolute().inset_0()),
      );
  }

  render(t, opts = {}) {
    const stop = (_e, cx) => cx.stop_propagation();
    const sidebarBottom = opts?.placement === "sidebar-bottom";

    const trigger = this.live.renderTopBarTrigger(t, {
      open: this.open,
      placement: opts?.placement,
      stop,
      onHover: (on, cx) => this.setHover("btn", on, cx),
      onClick: (_e, cx) => this.toggle(cx),
    });

    return Popup.new("usage-popup", trigger)
      .anchor(sidebarBottom ? "bottom_left" : "top_right")
      .when(sidebarBottom, (el) => el.w_full().min_w(0))
      .when(this.open, (el) =>
        el.content(
          div()
            .id("usage-card-bridge")
            [sidebarBottom ? "pb" : "pt"](6)
            .on_mouse_down("left", stop)
            .on_mouse_down("right", stop)
            .on_mouse_move((e, cx) => this.handleDragMove(e, cx))
            .on_mouse_up("left", (_e, cx) => {
              const drag = this.dragState;
              if (!drag) return;
              if (
                (drag.scope === "filter" || drag.scope === "filter-click") &&
                !drag.dragging
              ) {
                this.dragState = null;
                this.toggleProviderVisibility(drag.id, cx);
              } else {
                this.finishDrag(cx);
              }
            })
            .on_scroll_wheel(stop)
            .on_hover((on, cx) => this.setHover("card", on, cx))
            .on_mouse_down_out((_e, cx) => {
              if (!this.hover.btn && this.open) {
                this.closePopup(cx);
              }
            })
            .child(this.renderCard(t)),
        ),
      );
  }
}

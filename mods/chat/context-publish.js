// Shared chat context usage, keyed by chat id and its live host address.
export const CONTEXT_SHARED = "quartz.chat.context";

const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const asNumber = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
const sameRecord = (a, b) => sameContextStats(a, b) && a.updatedAt === b.updatedAt;
const TELEMETRY_NUMBERS = ["rate", "ttftMs", "cacheHitPct", "outputTokens"];
const TELEMETRY_FLAGS = ["rateEstimated", "streaming"];
const owners = new Map(); // key → { views: Set<ContextPublisher>, record: last record written here }

export function contextRecord(usage, model, updatedAt = Date.now(), telemetry = null) {
  const record = {
    pct: asNumber(usage?.percent),
    used: asNumber(usage?.contextTokens),
    window: asNumber(usage?.contextWindow ?? model?.contextWindow),
    updatedAt,
  };
  if (isObject(telemetry)) {
    for (const key of TELEMETRY_NUMBERS) {
      const value = asNumber(telemetry[key]);
      if (value !== null) record[key] = value;
    }
    for (const key of TELEMETRY_FLAGS) {
      if (typeof telemetry[key] === "boolean") record[key] = telemetry[key];
    }
  }
  return record;
}

export function contextKeys(chatId, terminalAddress) {
  return [...new Set([
    ...(typeof terminalAddress === "string" && terminalAddress ? [terminalAddress] : []),
    ...(typeof chatId === "string" && chatId ? [`chat:${chatId}`] : []),
  ])];
}

export function sameContextStats(a, b) {
  return Boolean(isObject(a) && isObject(b)
    && a.pct === b.pct && a.used === b.used && a.window === b.window
    && [...TELEMETRY_NUMBERS, ...TELEMETRY_FLAGS].every((key) => a[key] === b[key]));
}

function merge(current, keys, record, onWrite, forceRefresh = false) {
  const base = isObject(current) ? current : {};
  let next = base;
  for (const key of keys) {
    if (forceRefresh && own(base, key)) {
      if (!sameContextStats(base[key], record)) continue;
      const updatedAt = asNumber(base[key].updatedAt);
      if (base[key].updatedAt === record.updatedAt || (updatedAt !== null && updatedAt > record.updatedAt)) continue;
      if (next === base) next = { ...base };
      next[key] = { ...base[key], updatedAt: record.updatedAt };
      onWrite?.(key, next[key]);
      continue;
    }
    if (own(base, key) && sameContextStats(base[key], record)) continue;
    if (next === base) next = { ...base };
    next[key] = { ...record };
    onWrite?.(key, next[key]);
  }
  return next;
}

export function mergeContextRecords(current, keys, record) {
  return merge(current, keys, record);
}

export function removeContextRecords(current, keys) {
  const base = isObject(current) ? current : {};
  let next = base;
  for (const key of keys) {
    if (!own(base, key)) continue;
    if (next === base) next = { ...base };
    delete next[key];
  }
  return next;
}

// Drop a key only after its last local publisher closes, and only if its value
// is still the last value this runtime wrote for it.
function release(owner, current, keys) {
  let next = current;
  for (const key of keys) {
    const state = owners.get(key);
    if (!state) continue;
    state.views.delete(owner);
    if (state.views.size) continue;
    if (state.record && sameRecord(isObject(next) ? next[key] : null, state.record)) {
      next = removeContextRecords(next, [key]);
    }
    owners.delete(key);
  }
  return next;
}

// Shared read/write are injected so the publisher and merge behavior can be
// exercised in Node without importing Herdr.
export class ContextPublisher {
  constructor({ chatId, readShared, setShared, now = Date.now, heartbeatMs = 120_000 }) {
    this.chatId = chatId;
    this.readShared = readShared;
    this.setShared = setShared;
    this.now = now;
    this.heartbeatMs = heartbeatMs;
    this.keys = new Set();
    this.record = null;
    this.closed = false;
  }

  publish({ usage, model, telemetry, terminalAddress = null } = {}) {
    if (this.closed || (!isObject(usage) && !isObject(telemetry))) return false;
    const record = contextRecord(usage, model, this.now(), telemetry);
    const hasContext = record.pct !== null || record.used !== null || record.window !== null;
    const hasTelemetry = [...TELEMETRY_NUMBERS, ...TELEMETRY_FLAGS].some((key) => record[key] != null);
    if (!hasContext && !hasTelemetry) return false;
    const keys = contextKeys(this.chatId, terminalAddress);
    const nextKeys = new Set(keys);
    const sameKeys = keys.length === this.keys.size && keys.every((key) => this.keys.has(key));
    const sameStats = sameContextStats(this.record, record);
    const forceRefresh = sameKeys && sameStats
      && record.updatedAt - this.record.updatedAt >= this.heartbeatMs;
    if (sameKeys && sameStats && !forceRefresh) return false;

    const current = this.readShared(CONTEXT_SHARED);
    for (const key of keys) if (!this.keys.has(key)) {
      let state = owners.get(key);
      if (!state) owners.set(key, state = { views: new Set(), record: null });
      state.views.add(this);
    }
    let next = merge(current, keys, record, (key, value) => { owners.get(key).record = value; }, forceRefresh);
    next = release(this, next, [...this.keys].filter((key) => !nextKeys.has(key)));
    this.keys = nextKeys;
    this.record = record;
    if (next !== current) this.setShared(CONTEXT_SHARED, next);
    return next !== current;
  }

  close() {
    if (this.closed) return false;
    this.closed = true;
    if (!this.keys.size) return false;
    const current = this.readShared(CONTEXT_SHARED);
    const next = release(this, current, [...this.keys]);
    this.keys.clear();
    if (next !== current) this.setShared(CONTEXT_SHARED, next);
    return next !== current;
  }
}

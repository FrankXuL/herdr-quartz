export const TELEMETRY_WINDOW_MS = 2_500;

const ASCII_TOKEN_WEIGHT = 0.25;
const WIDE_TOKEN_WEIGHT = 1;

export function createTelemetryState() {
  return {
    startedAt: null,
    firstOutputAt: null,
    generationStartedAt: null,
    generationMs: 0,
    streaming: false,
    samples: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    hasNativeUsage: false,
    rate: null,
    rateEstimated: null,
    ttftMs: null,
    cacheHitPct: null,
    codexThreadId: null,
    codexTurnIds: [],
  };
}

export function startTelemetryRun(startedAt, event = {}) {
  const state = { ...createTelemetryState(), startedAt, streaming: true };
  return addCodexTurn(state, event);
}

export function observeTelemetryEvent(state, event, at, provider) {
  if (!event || event.parent) return state;

  switch (event.type) {
    case "run_started":
      return state.streaming ? addCodexTurn(state, event) : startTelemetryRun(at, event);
    case "run_turn_started":
      return addCodexTurn(state, event);
    case "assistant_start":
      return !state.streaming || state.generationStartedAt !== null
        ? state
        : { ...state, generationStartedAt: at };
    case "assistant_delta":
      return addTelemetryDelta(state, event.delta, at, event.kind);
    case "assistant_end": {
      const next = closeGeneration(state, at);
      if (provider === "codex" || !event.usage || !next.streaming) return next;
      return addTelemetryUsage(next, event.usage, at, false);
    }
    case "codex_usage":
      if (!codexUsageBelongsToRun(state, event)) return state;
      return addTelemetryUsage(state, event.usage, at, false);
    case "run_settled": {
      const next = closeGeneration(state, at);
      return next.streaming ? { ...next, streaming: false } : next;
    }
    default:
      return state;
  }
}

export function addTelemetryDelta(state, delta, at, kind = "text") {
  if (!state.streaming || (kind !== "text" && kind !== "thinking") || typeof delta !== "string" || !delta) return state;
  const tokens = estimateTextTokens(delta);
  if (!tokens) return state;

  const firstOutputAt = state.firstOutputAt ?? at;
  const samples = [
    ...state.samples.filter((sample) => sample.at >= at - TELEMETRY_WINDOW_MS),
    { at, tokens },
  ];
  return {
    ...state,
    firstOutputAt,
    generationStartedAt: state.generationStartedAt ?? at,
    samples,
    rate: estimateRate(samples, at),
    rateEstimated: true,
    ttftMs: state.ttftMs ?? (state.startedAt === null ? null : Math.max(0, firstOutputAt - state.startedAt)),
  };
}

export function addTelemetryUsage(state, usage, at, closeSegment = true) {
  if (state.startedAt === null || !usage || typeof usage !== "object") return state;
  const next = closeSegment ? closeGeneration(state, at) : state;
  const input = tokenCount(usage.input);
  const output = tokenCount(usage.output);
  const cacheRead = tokenCount(usage.cacheRead);
  const cacheWrite = tokenCount(usage.cacheWrite);
  if ([input, output, cacheRead, cacheWrite].every((value) => value === null)) return next;

  const totals = {
    input: next.usage.input + (input ?? 0),
    output: next.usage.output + (output ?? 0),
    cacheRead: next.usage.cacheRead + (cacheRead ?? 0),
    cacheWrite: next.usage.cacheWrite + (cacheWrite ?? 0),
  };
  const cacheTotal = totals.input + totals.cacheRead + totals.cacheWrite;
  const generationMs = next.generationMs + (next.generationStartedAt === null ? 0 : Math.max(0, at - next.generationStartedAt));
  const hasNativeRate = totals.output > 0 && generationMs > 0;

  return {
    ...next,
    usage: totals,
    hasNativeUsage: true,
    rate: hasNativeRate ? totals.output * 1_000 / generationMs : next.rate,
    rateEstimated: hasNativeRate ? false : next.rateEstimated,
    cacheHitPct: cacheTotal > 0 ? totals.cacheRead * 100 / cacheTotal : next.cacheHitPct,
  };
}

export function settleTelemetryRun(state, at = state.generationStartedAt ?? state.startedAt) {
  const next = closeGeneration(state, at);
  return next.streaming ? { ...next, streaming: false } : next;
}

export function telemetryPayload(state) {
  return {
    ...(state.rateEstimated !== null ? { rate: state.rate, rateEstimated: state.rateEstimated } : {}),
    ...(state.ttftMs !== null ? { ttftMs: state.ttftMs } : {}),
    ...(state.cacheHitPct !== null ? { cacheHitPct: state.cacheHitPct } : {}),
    ...(state.hasNativeUsage ? { outputTokens: state.usage.output } : {}),
    streaming: state.streaming,
  };
}

function closeGeneration(state, at) {
  if (state.generationStartedAt === null) return state;
  const next = {
    ...state,
    generationMs: state.generationMs + Math.max(0, at - state.generationStartedAt),
    generationStartedAt: null,
  };
  return calibrateNativeRate(next);
}

function calibrateNativeRate(state) {
  if (!state.hasNativeUsage || state.usage.output <= 0 || state.generationMs <= 0) return state;
  return {
    ...state,
    rate: state.usage.output * 1_000 / state.generationMs,
    rateEstimated: false,
  };
}

function addCodexTurn(state, event) {
  if (!state.streaming || typeof event.threadId !== "string" || typeof event.turnId !== "string") return state;
  if (state.codexThreadId && state.codexThreadId !== event.threadId) return state;
  if (state.codexTurnIds.includes(event.turnId)) return state;
  return {
    ...state,
    codexThreadId: state.codexThreadId ?? event.threadId,
    codexTurnIds: [...state.codexTurnIds, event.turnId],
  };
}

function codexUsageBelongsToRun(state, event) {
  return typeof event.threadId === "string"
    && event.threadId === state.codexThreadId
    && typeof event.turnId === "string"
    && state.codexTurnIds.includes(event.turnId);
}

function estimateRate(samples, at) {
  const start = Math.max(samples[0]?.at ?? at, at - TELEMETRY_WINDOW_MS);
  const elapsed = at - start;
  if (elapsed <= 0) return null;
  const tokens = samples.reduce((sum, sample) => sum + sample.tokens, 0);
  return tokens * 1_000 / elapsed;
}

function estimateTextTokens(text) {
  let tokens = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    tokens += isWideCharacter(codePoint) ? WIDE_TOKEN_WEIGHT : ASCII_TOKEN_WEIGHT;
  }
  return tokens;
}

function isWideCharacter(codePoint) {
  return codePoint >= 0x2e80 && codePoint <= 0x9fff
    || codePoint >= 0xf900 && codePoint <= 0xfaff
    || codePoint >= 0x20000 && codePoint <= 0x323af
    || codePoint >= 0x3040 && codePoint <= 0x30ff
    || codePoint >= 0xac00 && codePoint <= 0xd7af;
}

function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null;
}

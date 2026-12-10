import assert from "node:assert/strict";
import test from "node:test";

import {
  addTelemetryDelta,
  addTelemetryUsage,
  createTelemetryState,
  observeTelemetryEvent,
  settleTelemetryRun,
  startTelemetryRun,
  telemetryPayload,
} from "../runtime/herdr-chat/host/telemetry.js";

test("streaming telemetry estimates TTFT and rate with ASCII and CJK weights", () => {
  let telemetry = startTelemetryRun(1_000);
  telemetry = addTelemetryDelta(telemetry, "abcd", 1_100, "text");
  assert.deepEqual(telemetryPayload(telemetry), {
    rate: null,
    rateEstimated: true,
    ttftMs: 100,
    streaming: true,
  });

  telemetry = addTelemetryDelta(telemetry, "中", 2_100, "thinking");
  assert.deepEqual(telemetryPayload(telemetry), {
    rate: 2,
    rateEstimated: true,
    ttftMs: 100,
    streaming: true,
  });
});

test("estimated rate only counts output from the trailing 2.5 second window", () => {
  let telemetry = startTelemetryRun(0);
  telemetry = addTelemetryDelta(telemetry, "abcd", 1_000, "text");
  telemetry = addTelemetryDelta(telemetry, "中", 4_000, "text");
  assert.equal(telemetryPayload(telemetry).rate, null);
  telemetry = addTelemetryDelta(telemetry, "中", 5_000, "text");

  assert.equal(telemetryPayload(telemetry).rate, 2);
  assert.equal(telemetryPayload(telemetry).rateEstimated, true);
});

test("native provider usage accumulates per-run increments and calibrates rate and cache hit percentage", () => {
  let telemetry = startTelemetryRun(0);
  telemetry = addTelemetryDelta(telemetry, "answer", 500, "text");
  telemetry = addTelemetryUsage(telemetry, { input: 50, output: 100, cacheRead: 30, cacheWrite: 20 }, 5_500);
  telemetry = addTelemetryDelta(telemetry, "next", 6_500, "text");
  telemetry = addTelemetryUsage(telemetry, { input: 5, output: 10, cacheRead: 5, cacheWrite: 0 }, 7_500);

  assert.deepEqual(telemetry.usage, { input: 55, output: 110, cacheRead: 35, cacheWrite: 20 });
  assert.deepEqual(telemetryPayload(telemetry), {
    rate: 55 / 3,
    rateEstimated: false,
    ttftMs: 500,
    cacheHitPct: 350 / 11,
    outputTokens: 110,
    streaming: true,
  });
});

test("settled telemetry keeps final metrics until the next run starts", () => {
  let telemetry = startTelemetryRun(0);
  telemetry = addTelemetryDelta(telemetry, "abcd", 1_000, "text");
  telemetry = addTelemetryDelta(telemetry, "efgh", 2_000, "text");
  const finalPayload = telemetryPayload(settleTelemetryRun(telemetry));

  assert.deepEqual(finalPayload, { rate: 2, rateEstimated: true, ttftMs: 1_000, streaming: false });
  assert.deepEqual(telemetryPayload(startTelemetryRun(3_000)), { streaming: true });
});

test("telemetry ignores non-output deltas and usage outside an active run", () => {
  const idle = createTelemetryState();
  assert.equal(addTelemetryDelta(idle, "ignored", 1, "tool"), idle);
  assert.equal(addTelemetryUsage(idle, { input: 5, output: 9 }, 1), idle);
  assert.deepEqual(telemetryPayload(idle), { streaming: false });
});

test("provider lifecycle events publish one calibrated per-run telemetry snapshot", () => {
  let telemetry = createTelemetryState();
  telemetry = observeTelemetryEvent(telemetry, { type: "run_started" }, 1_000);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start" }, 1_050);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "abcd" }, 1_100);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_end", content: [] }, 2_100);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start" }, 6_000);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "thinking", delta: "中" }, 6_100);
  telemetry = observeTelemetryEvent(telemetry, {
    type: "assistant_end",
    usage: { input: 2, output: 12, cacheRead: 2, cacheWrite: 0 },
  }, 7_100);
  telemetry = observeTelemetryEvent(telemetry, { type: "run_settled" }, 8_000);

  assert.deepEqual(telemetryPayload(telemetry), {
    rate: 240 / 43,
    rateEstimated: false,
    ttftMs: 100,
    cacheHitPct: 50,
    outputTokens: 12,
    streaming: false,
  });
});

test("subagent deltas and usage do not change the host run's telemetry", () => {
  let telemetry = observeTelemetryEvent(createTelemetryState(), { type: "run_started" }, 0);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start", parent: "spawn-1" }, 100);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", parent: "spawn-1", kind: "text", delta: "child" }, 200);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_end", parent: "spawn-1", usage: { input: 20, output: 40 } }, 1_000);
  telemetry = observeTelemetryEvent(telemetry, { type: "run_settled" }, 1_100);

  assert.deepEqual(telemetryPayload(telemetry), { streaming: false });
});

test("new assistant output switches back to a live estimate after native calibration", () => {
  let telemetry = observeTelemetryEvent(createTelemetryState(), { type: "run_started" }, 0);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start" }, 100);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "abcd" }, 200);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_end", usage: { input: 2, output: 100 } }, 1_200);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start" }, 5_000);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "abcd" }, 5_100);
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "efgh" }, 5_200);

  assert.deepEqual(telemetryPayload(telemetry), {
    rate: 20,
    rateEstimated: true,
    ttftMs: 200,
    cacheHitPct: 0,
    outputTokens: 100,
    streaming: true,
  });
});

test("Codex cumulative usage is scoped to run turns, deduped, and accepts late final usage", () => {
  let telemetry = observeTelemetryEvent(createTelemetryState(), {
    type: "run_started", threadId: "main", turnId: "turn-1",
  }, 0, "codex");
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start" }, 100, "codex");
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "abcd" }, 200, "codex");
  telemetry = observeTelemetryEvent(telemetry, { type: "assistant_end", usage: { input: 9, output: 90 } }, 1_100, "codex");
  telemetry = observeTelemetryEvent(telemetry, {
    type: "codex_usage", threadId: "main", turnId: "turn-1",
    usage: { input: 10, output: 7, cacheRead: 3, cacheWrite: 0 },
  }, 1_200, "codex");
  telemetry = observeTelemetryEvent(telemetry, { type: "run_settled" }, 1_300, "codex");
  telemetry = observeTelemetryEvent(telemetry, {
    type: "codex_usage", threadId: "main", turnId: "turn-1",
    usage: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0 },
  }, 4_000, "codex");

  assert.deepEqual(telemetryPayload(telemetry), {
    rate: 9,
    rateEstimated: false,
    ttftMs: 200,
    cacheHitPct: 300 / 13,
    outputTokens: 9,
    streaming: false,
  });

  telemetry = observeTelemetryEvent(telemetry, {
    type: "run_started", threadId: "main", turnId: "turn-2",
  }, 5_000, "codex");
  telemetry = observeTelemetryEvent(telemetry, {
    type: "codex_usage", threadId: "main", turnId: "turn-1",
    usage: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 },
  }, 5_100, "codex");
  assert.deepEqual(telemetryPayload(telemetry), { streaming: true });
});

test("Codex native usage before final output is recalibrated at end without counting late usage wait", () => {
  for (const endEvent of ["assistant_end", "run_settled"]) {
    let telemetry = observeTelemetryEvent(createTelemetryState(), {
      type: "run_started", threadId: "main", turnId: "turn-1",
    }, 0, "codex");
    telemetry = observeTelemetryEvent(telemetry, { type: "assistant_start" }, 100, "codex");
    telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "abcd" }, 200, "codex");
    telemetry = observeTelemetryEvent(telemetry, {
      type: "codex_usage", threadId: "main", turnId: "turn-1",
      usage: { input: 20, output: 100, cacheRead: 0, cacheWrite: 0 },
    }, 600, "codex");
    telemetry = observeTelemetryEvent(telemetry, { type: "assistant_delta", kind: "text", delta: "efgh" }, 800, "codex");
    telemetry = observeTelemetryEvent(telemetry, { type: endEvent }, 1_200, "codex");

    assert.equal(telemetry.generationMs, 1_100);
    assert.equal(telemetryPayload(telemetry).rate, 100_000 / 1_100);
    assert.equal(telemetryPayload(telemetry).rateEstimated, false);

    telemetry = observeTelemetryEvent(telemetry, {
      type: "codex_usage", threadId: "main", turnId: "turn-1",
      usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 0 },
    }, 5_000, "codex");
    if (endEvent === "assistant_end") telemetry = observeTelemetryEvent(telemetry, { type: "run_settled" }, 6_000, "codex");

    assert.equal(telemetry.generationMs, 1_100, "the 3.8 s wait after generation is excluded");
    assert.deepEqual(telemetryPayload(telemetry), {
      rate: 100,
      rateEstimated: false,
      ttftMs: 200,
      cacheHitPct: 0,
      outputTokens: 110,
      streaming: false,
    });
  }
});

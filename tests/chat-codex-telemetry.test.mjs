import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");

function classFrom(marker, expression, context) {
  const start = source.indexOf(marker);
  const end = source.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, `expected bundled class ${marker}`);
  return vm.runInNewContext(`${source.slice(start, end + 3)}\n${expression};`, context);
}

const text = (value) => typeof value === "string" ? value : undefined;
const num = (value) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const usageOf3 = (raw) => {
  const cacheRead = Math.max(0, raw.cachedInputTokens ?? 0);
  const cacheWrite = Math.max(0, raw.cacheWriteInputTokens ?? 0);
  return {
    input: Math.max(0, (raw.inputTokens ?? 0) - cacheRead - cacheWrite),
    output: Math.max(0, raw.outputTokens ?? 0),
    cacheRead,
    cacheWrite,
    cost: null,
  };
};
const addUsage = (left, right) => left
  ? { input: left.input + right.input, output: left.output + right.output, cacheRead: left.cacheRead + right.cacheRead, cacheWrite: left.cacheWrite + right.cacheWrite, cost: null }
  : right;

const CodexMapper = classFrom("var CodexMapper = class {", "CodexMapper", {
  TEXT_ITEMS: new Set(["agentMessage", "reasoning", "plan"]),
  NON_TOOLS: new Set(["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction", "hookPrompt", "enteredReviewMode", "exitedReviewMode", "subAgentActivity"]),
  str4: text,
  num4: num,
  userContent: () => ({ text: "", images: 0, imageBlocks: [] }),
  toolArgs: (item) => ({ tool: item.tool, receiverThreadIds: item.receiverThreadIds ?? [] }),
  toolResult: () => ({ output: "", images: [], isError: false, declined: false }),
  planStatus: () => "pending",
  usageOf3,
  addUsage2: addUsage,
  subtractUsage3: (current, previous) => ({
    input: Math.max(0, current.input - previous.input),
    output: Math.max(0, current.output - previous.output),
    cacheRead: Math.max(0, current.cacheRead - previous.cacheRead),
    cacheWrite: Math.max(0, current.cacheWrite - previous.cacheWrite),
    cost: null,
  }),
  hasUsage3: (usage) => usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0,
});

const CodexAdapter = classFrom("var CodexAdapter = class {", "CodexAdapter", {
  CODEX_TOOLS: {},
  CODEX_PERMISSION_MODES: [],
  CodexMapper,
  readImageFile: () => null,
  str6: text,
});

function adapterHarness() {
  const events = [];
  const adapter = new CodexAdapter({ command: "codex", args: [], cwd: "/repo" });
  adapter.thread = "main-thread";
  adapter.mapper.reset(adapter.thread);
  adapter.host = { emit: (event) => events.push(event), log() {}, running: true, working: true };
  adapter.emitModel = () => {};
  return { adapter, events };
}

function tokenCount({ input, cached = 0, write = 0, output }) {
  return {
    inputTokens: input,
    cachedInputTokens: cached,
    cacheWriteInputTokens: write,
    outputTokens: output,
    totalTokens: input + output,
  };
}

test("Codex cumulative usage notifications become deduplicated per-turn increments", () => {
  const mapper = new CodexMapper();
  mapper.reset("main-thread");
  const updates = [
    {
      turnId: "turn-1",
      tokenUsage: {
        last: tokenCount({ input: 10, cached: 3, write: 1, output: 4 }),
        total: tokenCount({ input: 100, cached: 30, write: 5, output: 40 }),
      },
    },
    {
      turnId: "turn-1",
      tokenUsage: {
        last: tokenCount({ input: 10, cached: 3, write: 2, output: 10 }),
        total: tokenCount({ input: 110, cached: 32, write: 8, output: 50 }),
      },
    },
  ];

  const first = mapper.notification("thread/tokenUsage/updated", { threadId: "main-thread", ...updates[0] });
  const repeated = mapper.notification("thread/tokenUsage/updated", { threadId: "main-thread", ...updates[1] });
  const duplicate = mapper.notification("thread/tokenUsage/updated", { threadId: "main-thread", ...updates[1] });

  assert.deepEqual(JSON.parse(JSON.stringify(first)), [{
    type: "codex_usage", threadId: "main-thread", turnId: "turn-1",
    usage: { input: 6, output: 4, cacheRead: 3, cacheWrite: 1, cost: null },
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(repeated)), [{
    type: "codex_usage", threadId: "main-thread", turnId: "turn-1",
    usage: { input: 5, output: 10, cacheRead: 2, cacheWrite: 3, cost: null },
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(duplicate)), []);
});

test("Codex adapter forwards token usage without needing an active assistant segment", () => {
  const { adapter, events } = adapterHarness();
  adapter.onNotification("thread/tokenUsage/updated", {
    threadId: "main-thread",
    turnId: "turn-1",
    tokenUsage: {
      last: tokenCount({ input: 10, cached: 3, output: 4 }),
      total: tokenCount({ input: 100, cached: 30, output: 40 }),
    },
  });

  assert.deepEqual(JSON.parse(JSON.stringify(events.filter((event) => event.type === "codex_usage"))), [{
    type: "codex_usage", threadId: "main-thread", turnId: "turn-1",
    usage: { input: 7, output: 4, cacheRead: 3, cacheWrite: 0, cost: null },
  }]);
});

test("Codex identifies every turn in a run for late usage attribution", () => {
  const { adapter, events } = adapterHarness();
  adapter.fresh = false;
  adapter.onTurnStarted({ id: "turn-1" });
  adapter.onTurnStarted({ id: "turn-2" });

  assert.deepEqual(JSON.parse(JSON.stringify(events.filter((event) => event.type === "run_started" || event.type === "run_turn_started"))), [
    { type: "run_started", threadId: "main-thread", turnId: "turn-1" },
    { type: "run_turn_started", threadId: "main-thread", turnId: "turn-2" },
  ]);
});

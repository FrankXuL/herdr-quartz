import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  CONTEXT_SHARED,
  ContextPublisher,
} from "../mods/chat/context-publish.js";
import {
  contextFor,
  contextLevel,
  contextPercent,
  contextPresentation,
  contextTerminals,
  formatTokens,
  supportedProviderForTerminal,
} from "../mods/wb-agents/context.js";
import {
  getProviderModelMetadata,
  parseClaudeContextOutput,
  parseTranscriptLine,
} from "../mods/wb-agents/context-transcript.mjs";
import {
  collectTuiReadings,
  parseTranscriptLine as parseTuiTranscriptLine,
  readTranscriptIncrementally,
} from "../mods/wb-agents/context-tui.mjs";

const summary = (reading) => reading && ({ tokens: reading.tokens, model: reading.model, contextWindow: reading.contextWindow });

async function loadAgentsClass(ports = {}) {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
  const bindings = {
    View: class {},
    props: () => null,
    checking: () => false,
    terminals: () => [],
    shared: () => ({}),
    appHome: () => "/app",
    exec: async () => ({ code: 1, stdout: "" }),
    contextFor,
    contextPercent,
    contextPresentation,
    contextTerminals,
    supportedProviderForTerminal,
    localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    ...ports,
  };
  const body = source
    .replace(/^import[^\n]*;\n/gm, "")
    .replace("export default class Agents", "class Agents");
  return new Function(...Object.keys(bindings), `${body}\nreturn Agents;`)(...Object.values(bindings));
}

test("a ContextPublisher skips empty stats and avoids repeated reads and writes for unchanged data", () => {
  let shared = { "term-unrelated": { pct: 10, used: 10_000, window: 100_000, updatedAt: 1 } };
  const calls = { read: 0, write: 0, now: 100 };
  const publisher = new ContextPublisher({
    chatId: "publisher-dedup",
    readShared: (key) => { assert.equal(key, CONTEXT_SHARED); calls.read++; return shared; },
    setShared: (key, value) => { assert.equal(key, CONTEXT_SHARED); calls.write++; shared = value; },
    now: () => calls.now,
  });

  assert.equal(publisher.publish({ usage: null }), false);
  assert.equal(publisher.publish({ usage: {}, model: {} }), false);
  assert.deepEqual(calls, { read: 0, write: 0, now: 100 });

  const stats = { percent: 40, contextTokens: 80_000, contextWindow: 200_000 };
  assert.equal(publisher.publish({ usage: stats }), true);
  calls.now = 200;
  assert.equal(publisher.publish({ usage: stats }), false);
  assert.equal(calls.read, 1);
  assert.equal(calls.write, 1);
  assert.deepEqual(shared, {
    "term-unrelated": { pct: 10, used: 10_000, window: 100_000, updatedAt: 1 },
    "chat:publisher-dedup": { pct: 40, used: 80_000, window: 200_000, updatedAt: 100 },
  });
  publisher.close();
});

test("unchanged chat context refreshes both shared keys every 120 seconds and stays fresh", () => {
  let shared = {};
  const calls = { now: 0, writes: 0 };
  const publisher = new ContextPublisher({
    chatId: "publisher-heartbeat",
    readShared: () => shared,
    setShared: (_key, value) => { calls.writes++; shared = value; },
    now: () => calls.now,
  });
  const usage = { percent: 40, contextTokens: 80_000, contextWindow: 200_000 };
  const terminalAddress = "term-heartbeat";

  assert.equal(publisher.publish({ usage, terminalAddress }), true);
  assert.equal(calls.writes, 1);
  calls.now = 119_999;
  assert.equal(publisher.publish({ usage, terminalAddress }), false);
  assert.equal(calls.writes, 1, "unchanged data does not write before its heartbeat is due");
  assert.equal(shared[terminalAddress].updatedAt, 0);
  assert.equal(shared["chat:publisher-heartbeat"].updatedAt, 0);

  calls.now = 120_000;
  assert.equal(publisher.publish({ usage, terminalAddress }), true);
  assert.equal(calls.writes, 2);
  assert.equal(shared[terminalAddress].updatedAt, 120_000);
  assert.equal(shared["chat:publisher-heartbeat"].updatedAt, 120_000);

  calls.now = 239_999;
  assert.equal(publisher.publish({ usage, terminalAddress }), false);
  assert.equal(calls.writes, 2);
  calls.now = 240_000;
  assert.equal(publisher.publish({ usage, terminalAddress }), true);
  assert.equal(shared[terminalAddress].updatedAt, 240_000);
  assert.equal(shared["chat:publisher-heartbeat"].updatedAt, 240_000);

  calls.now = 300_001;
  assert.ok(calls.now > 5 * 60_000, "the original publication is now stale by age");
  assert.equal(contextFor({ shared, address: terminalAddress, chatId: "publisher-heartbeat", now: calls.now }), shared[terminalAddress]);
  publisher.close();
});

test("an idle publisher heartbeat preserves newer stats from another view of the same chat", () => {
  let shared = {};
  let now = 0;
  let writes = 0;
  const createPublisher = () => new ContextPublisher({
    chatId: "publisher-heartbeat-newer-view",
    readShared: () => shared,
    setShared: (_key, value) => { writes++; shared = value; },
    now: () => now,
  });
  const idle = createPublisher();
  const active = createPublisher();
  const terminalAddress = "term-heartbeat-newer-view";
  const idleUsage = { percent: 20, contextTokens: 40_000, contextWindow: 200_000 };
  const latestUsage = { percent: 35, contextTokens: 70_000, contextWindow: 200_000 };

  idle.publish({ usage: idleUsage, terminalAddress });
  now = 60_000;
  active.publish({ usage: latestUsage, terminalAddress });
  const latestTerminal = { pct: 35, used: 70_000, window: 200_000, updatedAt: 60_000 };
  const latestChat = { ...latestTerminal };
  assert.deepEqual(shared[terminalAddress], latestTerminal);
  assert.deepEqual(shared["chat:publisher-heartbeat-newer-view"], latestChat);

  now = 120_000;
  assert.equal(idle.publish({ usage: idleUsage, terminalAddress }), false);
  assert.equal(writes, 2, "the stale view does not replace or rewrite the newer shared reading");
  assert.deepEqual(shared[terminalAddress], latestTerminal);
  assert.deepEqual(shared["chat:publisher-heartbeat-newer-view"], latestChat);
  idle.close();
  assert.deepEqual(shared[terminalAddress], latestTerminal);
  active.close();
});

test("a ContextPublisher adds a late live terminal identity and removes its previous one", () => {
  let shared = {};
  const publisher = new ContextPublisher({
    chatId: "publisher-identity",
    readShared: () => shared,
    setShared: (_key, value) => { shared = value; },
    now: () => 100,
  });
  const usage = { percent: 40, contextTokens: 80_000, contextWindow: 200_000 };

  publisher.publish({ usage });
  assert.equal(shared["chat:publisher-identity"].pct, 40);
  assert.equal(publisher.publish({ usage, terminalAddress: "term-old" }), true);
  assert.deepEqual(Object.keys(shared).sort(), ["chat:publisher-identity", "term-old"]);
  assert.equal(publisher.publish({ usage, terminalAddress: "term-new" }), true);
  assert.equal(shared["term-old"], undefined);
  assert.equal(shared["term-new"].pct, 40);
  publisher.close();
  assert.deepEqual(shared, {});
});

test("independent publishers preserve each other's latest records across shared map writes", () => {
  let shared = { "term-external": { pct: 8, used: 8_000, window: 100_000, updatedAt: 1 } };
  const publisher = (chatId, now) => new ContextPublisher({
    chatId,
    readShared: () => shared,
    setShared: (_key, value) => { shared = value; },
    now: () => now,
  });
  const first = publisher("publisher-window-a", 100);
  const second = publisher("publisher-window-b", 200);

  first.publish({ usage: { percent: 25, contextTokens: 50_000, contextWindow: 200_000 }, terminalAddress: "term-a" });
  second.publish({ usage: { percent: 75, contextTokens: 150_000, contextWindow: 200_000 }, terminalAddress: "term-b" });

  assert.equal(shared["term-a"].pct, 25);
  assert.equal(shared["chat:publisher-window-a"].pct, 25);
  assert.equal(shared["term-b"].pct, 75);
  assert.equal(shared["chat:publisher-window-b"].pct, 75);
  assert.equal(shared["term-external"].pct, 8);
  first.close();
  assert.equal(shared["term-b"].pct, 75);
  assert.equal(shared["chat:publisher-window-b"].pct, 75);
  second.close();
  assert.deepEqual(shared, { "term-external": { pct: 8, used: 8_000, window: 100_000, updatedAt: 1 } });
});

test("closing one same-runtime publisher leaves shared identities until the last owner closes", () => {
  let shared = {};
  const publisher = (now) => new ContextPublisher({
    chatId: "publisher-duplicate-owner",
    readShared: () => shared,
    setShared: (_key, value) => { shared = value; },
    now: () => now,
  });
  const first = publisher(100);
  const second = publisher(200);

  first.publish({ usage: { percent: 20, contextTokens: 20_000, contextWindow: 100_000 }, terminalAddress: "term-duplicate" });
  second.publish({ usage: { percent: 21, contextTokens: 21_000, contextWindow: 100_000 }, terminalAddress: "term-duplicate" });
  first.close();
  assert.equal(shared["term-duplicate"].pct, 21);
  assert.equal(shared["chat:publisher-duplicate-owner"].pct, 21);

  second.close();
  assert.deepEqual(shared, {});
});

test("chat main publishes state and live host identity updates, then cleans up on close", async () => {
  const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  assert.match(source, /ContextPublisher.*from "\.\/context-publish\.js"/);
  assert.match(source, /new ContextPublisher\(\{/);

  const afterState = source.match(/\n  afterState\(cx\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(afterState, /this\.publishContext\(\)/, "snapshots and state patches must publish the latest usage");

  assert.match(source, /cx\.timer\.every\(400, \(cx\) => this\.tick\(cx\)\)/);
  const tick = source.match(/\n  tick\(cx\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(tick, /this\.publishContext\(\)/, "the existing host poll must add a terminal key when identity arrives late");
  const keepPin = source.match(/\n  keepPin\(\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(keepPin, /this\.contextHostAddress = term\?\.address \?\? null/);
  const publish = source.match(/\n  publishContext\(\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(publish, /this\.contextPublisher\?\.publish\(\{ usage: s\.usage, model: s\.model, terminalAddress: this\.contextHostAddress/);

  const close = source.match(/\n  close\(\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(close, /this\.contextPublisher\?\.close\(\)/);
});

test("context source priority is fresh terminal shared record, fresh chat shared record, then TUI reading", () => {
  const addressReading = { pct: 31, updatedAt: 999_900 };
  const chatReading = { pct: 62, updatedAt: 999_900 };
  const tuiReading = { pct: 84 };
  const shared = { "term-1": addressReading, "chat:chat-1": chatReading };

  assert.equal(contextFor({ shared, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), addressReading);
  assert.equal(contextFor({ shared: { "chat:chat-1": chatReading }, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), chatReading);
  assert.equal(contextFor({ shared: { "term-1": { ...addressReading, updatedAt: 0 }, "chat:chat-1": chatReading }, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), chatReading);
  assert.equal(contextFor({ shared: { "chat:chat-1": { ...chatReading, updatedAt: 0 } }, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), tuiReading);
  assert.equal(contextFor({ shared: { "term-1": { ...addressReading, updatedAt: 0 } }, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), tuiReading);
  assert.equal(contextFor({ shared: {}, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1" }), tuiReading);
});

test("stale shared terminal and chat readings expire, while local TUI snapshots remain eligible", () => {
  const oldAddress = { pct: 22, updatedAt: 0 };
  const oldChat = { pct: 44, updatedAt: 0 };
  const tuiReading = { pct: 88 };

  assert.equal(contextFor({ shared: { "term-1": oldAddress, "chat:chat-1": oldChat }, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), tuiReading);
  assert.equal(contextFor({ shared: { "term-1": oldAddress }, tui: { "term-1": tuiReading }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), tuiReading);
  assert.equal(contextFor({ shared: { "chat:chat-1": oldChat }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), null);
  assert.equal(contextFor({ shared: { "chat:chat-1": { pct: 44 } }, address: "term-1", chatId: "chat-1", now: 1_000_000 }), null);
});

test("context percentage levels use fractional thresholds and derive from token counts", () => {
  assert.equal(contextPercent({ pct: 49.999 }), 49.999);
  assert.equal(contextLevel({ pct: 49.999 }), "normal");
  assert.equal(contextLevel({ pct: 50 }), "warn");
  assert.equal(contextLevel({ pct: 79.999 }), "warn");
  assert.equal(contextLevel({ pct: 80 }), "high");
  assert.equal(contextPercent({ pct: 130 }), 100);
  assert.equal(contextPercent({ pct: -3 }), 0);
  assert.equal(contextPercent({ used: 76_000, window: 200_000 }), 38);
  assert.equal(contextPercent({ used: 10, window: 0 }), null);
  assert.equal(contextLevel({}), null);
});

test("context token and tooltip formatting omit missing clauses cleanly", () => {
  assert.equal(formatTokens(76_000), "76k");
  assert.equal(formatTokens(1_000_000), "1.0M");
  assert.equal(formatTokens(1_500_000), "1.5M");
  assert.equal(formatTokens(-1), null);

  assert.deepEqual(contextPresentation({ pct: 38.4, used: 76_000, window: 200_000 }), {
    percent: 38.4,
    level: "normal",
    tooltip: "Context 38% used · 76k / 200k tokens · 62% left",
  });
  assert.deepEqual(contextPresentation({ pct: 38 }), {
    percent: 38,
    level: "normal",
    tooltip: "Context 38% used · 62% left",
  });
  assert.deepEqual(contextPresentation({ used: 76_000, window: 200_000 }), {
    percent: 38,
    level: "normal",
    tooltip: "Context 38% used · 76k / 200k tokens · 62% left",
  });
  assert.deepEqual(contextPresentation({}), { percent: null, level: null, tooltip: "" });
});

test("context collection identifies only distinct live local terminals with supported providers", () => {
  assert.equal(supportedProviderForTerminal({ status: { app: "claude-code" } }), "claude");
  assert.equal(supportedProviderForTerminal({ agent: "agy" }), "antigravity");

  assert.deepEqual(contextTerminals([
    { address: "term-1", state: "live", agent: "claude-code" },
    { address: "term-1", state: "live", agent: "claude" },
    { address: "remote/term-2", state: "live", agent: "codex" },
    { address: "term-3", state: "dead", agent: "codex" },
    { address: "term-4", state: "live", agent: "shell" },
    { address: "term-5", state: "live", agent: "agy" },
  ]), [
    { address: "term-1", state: "live", agent: "claude-code" },
    { address: "term-5", state: "live", agent: "agy" },
  ]);
});

test("Agents main polls uncovered live terminals, passes covered identities as skips, and renders readings", async () => {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
  assert.match(source, /cx\.timer\.every\(10000, \(cx\) => this\.pollContext\(cx\)\)/);

  const poll = source.match(/\n  pollContext\(cx\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(poll, /if \(checking\(\) \|\| this\.contextPolling\) return/);
  assert.match(poll, /contextTerminals\(terminals\(\), shared\("quartz\.providers\.registry"\)\)/);
  assert.match(poll, /contextFor\(\{[\s\S]*shared: store[\s\S]*address: terminal\.address[\s\S]*chatId: terminal\.labels\?\.\["herdr-chat\.chat"\]/);
  assert.match(poll, /skip\.push\(terminal\.address\)/, "fresh shared chat readings should not trigger a transcript scan");
  assert.match(poll, /args\.push\("--skip", skip\.join\(","\)\)/);
  assert.match(poll, /exec\("node", args\)/);
  assert.match(poll, /this\.contextReadings = readings/);

  const resolve = source.match(/\n  contextForTerminal\(terminal, contextStore\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(resolve, /shared: contextStore/);
  assert.match(resolve, /tui: supportedProviderForTerminal\(terminal, shared\("quartz\.providers\.registry"\)\) \? this\.contextReadings : \{\}/);
  assert.match(source, /\.tooltip\(tooltip\)/);
  assert.match(source, /\.w\(`\$\{percent\}%`\)/);
});

test("Agents starts an immediate context poll only outside checking mode", async () => {
  let checking = false;
  const terminal = { address: "term-init-poll", state: "live", agent: "claude" };
  const Agents = await loadAgentsClass({ terminals: () => [terminal], checking: () => checking });
  const pending = [];
  const intervals = [];
  const cx = {
    timer: { every: (ms) => intervals.push(ms) },
    spawn: (task) => pending.push(task),
    notify() {},
  };

  new Agents().init({}, cx);
  assert.equal(pending.length, 1, "init starts the first context read immediately");
  assert.ok(intervals.includes(10_000), "later context reads use the existing polling interval");

  checking = true;
  new Agents().init({}, cx);
  assert.equal(pending.length, 1, "checking mode does not start a context read");
  assert.equal(intervals.filter((ms) => ms === 10_000).length, 1);
});

test("Agents clear local readings only when no uncovered live terminal remains", async () => {
  const terminal = {
    address: "term-covered-poll",
    state: "live",
    agent: "claude",
    labels: { "herdr-chat.chat": "chat-covered-poll" },
  };
  let liveTerminals = [];
  let contextStore = {};
  const Agents = await loadAgentsClass({ terminals: () => liveTerminals, shared: () => contextStore });
  const agentView = new Agents();
  let notifications = 0;
  let spawns = 0;
  const cx = { notify: () => notifications++, spawn: () => spawns++ };

  agentView.contextReadings = { "term-previous": { pct: 22 } };
  agentView.pollContext(cx);
  assert.deepEqual(agentView.contextReadings, {});
  assert.equal(notifications, 1, "an empty terminal list clears old local readings and notifies");

  agentView.contextReadings = { "term-previous": { pct: 22 } };
  liveTerminals = [terminal];
  contextStore = { "chat:chat-covered-poll": { pct: 40, updatedAt: Date.now() } };
  agentView.pollContext(cx);
  assert.deepEqual(agentView.contextReadings, {});
  assert.equal(notifications, 2, "all terminals covered by fresh shared readings also clear old local data");
  assert.equal(spawns, 0);

  agentView.contextReadings = { "term-previous": { pct: 22 } };
  contextStore = {};
  agentView.pollContext(cx);
  assert.deepEqual(agentView.contextReadings, { "term-previous": { pct: 22 } }, "an uncovered terminal keeps old readings while its refresh is pending");
  assert.equal(spawns, 1);
});

test("Agents notify only when a successful TUI poll changes the readings", async () => {
  const terminal = { address: "term-dedup-poll", state: "live", agent: "claude" };
  const previous = { "term-dedup-poll": { pct: 38, used: 76_000, window: 200_000 } };
  let resultReadings = { "term-dedup-poll": { pct: 38, used: 76_000, window: 200_000 } };
  const Agents = await loadAgentsClass({
    terminals: () => [terminal],
    shared: () => ({}),
    exec: async () => ({ code: 0, stdout: JSON.stringify({ readings: resultReadings }) }),
  });
  const agentView = new Agents();
  agentView.contextReadings = previous;
  const pending = [];
  let notifications = 0;
  const cx = { spawn: (task) => pending.push(task), notify: () => notifications++ };
  const runPending = async () => pending.shift()({ notify: () => notifications++ });

  agentView.pollContext(cx);
  await runPending();
  assert.strictEqual(agentView.contextReadings, previous, "identical results preserve the cached object");
  assert.equal(notifications, 0, "identical results do not notify the UI");

  resultReadings = { "term-dedup-poll": { pct: 42, used: 84_000, window: 200_000 } };
  agentView.pollContext(cx);
  await runPending();
  assert.deepEqual(agentView.contextReadings, resultReadings);
  assert.equal(notifications, 1, "a changed successful result notifies once");
});

test("primary agent context meter indents under its icon", async () => {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
  const row = source.match(/const row = \(a, i, subs = \[\]\) => \{([\s\S]*?)\n    \};/)?.[1] ?? "";
  assert.match(row, /const pic = icon\(a\.program, 16, t\.foreground\)/);
  assert.match(row, /this\.contextMeter\(t, context, `context-\$\{a\.address\}`, pic \? 25 : 0\)/);
});

test("sub-agent rows use their terminal session label and keep existing name fallbacks", async () => {
  const element = () => {
    const node = { _children: [] };
    let proxy;
    proxy = new Proxy(node, {
      get(target, key) {
        if (key === "child") return (child) => { target._children.push(child); return proxy; };
        if (key === "children") return (children) => { target._children.push(...children); return proxy; };
        if (key === "when") return (condition, callback) => { if (condition) callback(proxy); return proxy; };
        if (key in target) return target[key];
        return () => proxy;
      },
    });
    return proxy;
  };
  const rowText = (node) => typeof node === "string"
    ? [node]
    : (node?._children ?? []).flatMap(rowText);
  const Agents = await loadAgentsClass({ div: element, h_flex: element, v_flex: element });
  const view = new Agents();
  view.listed = new Map();
  const terminals = [
    {
      address: "codex-host-1",
      parent: "parent",
      state: "live",
      status: "idle",
      name: "codex-host-1",
      labels: {
        "herdr-chat.chat": "chat-1",
        "herdr-chat.role": "delegated-host",
        "herdr-chat.provider": "codex",
        "herdr-chat.session-label": "codex #1",
      },
    },
    {
      address: "codex-host-2",
      parent: "parent",
      state: "live",
      status: "idle",
      name: "codex-host-2",
      labels: {
        "herdr-chat.chat": "chat-2",
        "herdr-chat.role": "delegated-host",
        "herdr-chat.provider": "codex",
        "herdr-chat.session-label": "codex #2",
      },
    },
  ];
  const rows = view.tree(terminals, "parent").map((sub) => rowText(view.subRow({}, sub, null, false, {})).join(""));

  assert.match(rows[0], /codex #1/);
  assert.doesNotMatch(rows[0], /codex #2/);
  assert.match(rows[1], /codex #2/);
  assert.doesNotMatch(rows[1], /codex #1/);

  const nameRow = rowText(view.subRow({}, {
    t: { ...terminals[0], labels: {} },
    lines: [],
  }, null, false, {})).join("");
  assert.match(nameRow, /codex-host-1/);
  assert.doesNotMatch(nameRow, /codex #1/);

  const templateRow = rowText(view.subRow({}, {
    t: { ...terminals[0], address: "fallback-template", labels: {}, name: "", template: "Codex helper" },
    lines: [],
  }, null, false, {})).join("");
  assert.match(templateRow, /Codex helper/);
  assert.doesNotMatch(templateRow, /codex #1/);
});

test("real Claude, Codex, and Antigravity transcript rows produce current context readings", () => {
  assert.equal(parseTuiTranscriptLine, parseTranscriptLine, "context-tui exposes the same tested transcript parser");

  const claude = {
    type: "assistant",
    isSidechain: false,
    message: {
      model: "claude-opus-4-7[1m]",
      usage: { input_tokens: 120_000, cache_read_input_tokens: 35_000, cache_creation_input_tokens: 5_000, output_tokens: 2_000 },
    },
  };
  assert.deepEqual(summary(parseTuiTranscriptLine("claude", JSON.stringify(claude))), {
    tokens: 160_000,
    model: "claude-opus-4-7[1m]",
    contextWindow: 1_000_000,
  });
  assert.equal(parseTuiTranscriptLine("claude", JSON.stringify({ ...claude, isSidechain: true })), null);

  const codex = {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: 172_000, cached_input_tokens: 118_000, total_tokens: 173_000 },
        last_token_usage: { input_tokens: 38_000, cached_input_tokens: 30_000, output_tokens: 300, total_tokens: 38_300 },
        model_context_window: 272_000,
      },
    },
  };
  const codexReading = parseTuiTranscriptLine("codex", JSON.stringify(codex));
  assert.deepEqual(summary(codexReading), {
    tokens: 38_300,
    model: null,
    contextWindow: 272_000,
  });
  assert.equal(codexReading.contextWindowExplicit, true);
  const codexTurn = parseTuiTranscriptLine("codex", JSON.stringify({
    type: "turn_context",
    payload: { model: "gpt-5.4-codex", model_context_window: 272_000 },
  }));
  assert.deepEqual(summary(codexTurn), { tokens: null, model: "gpt-5.4-codex", contextWindow: 272_000 });
  assert.equal(codexTurn.contextWindowExplicit, true);
  assert.deepEqual(summary(parseTuiTranscriptLine("codex", JSON.stringify({
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: 38_000, cached_input_tokens: 30_000 }, model_context_window: 272_000 } },
  }))), { tokens: 38_000, model: null, contextWindow: 272_000 });
  assert.equal(parseTuiTranscriptLine("codex", JSON.stringify({
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: 172_000 }, model_context_window: 272_000 } },
  })), null, "lifetime totals alone are not context occupancy");

  const antigravity = {
    type: "PLANNER_RESPONSE",
    model: "gemini-2.5-pro",
    input_tokens: 160_000,
    cache_read_tokens: 40_000,
    output_tokens: 800,
    content: "ignored",
  };
  assert.deepEqual(summary(parseTuiTranscriptLine("antigravity", JSON.stringify(antigravity))), {
    tokens: 200_000,
    model: "gemini-2.5-pro",
    contextWindow: 1_000_000,
  });
  assert.deepEqual(summary(parseTuiTranscriptLine("antigravity", JSON.stringify({
    type: "PLANNER_RESPONSE",
    input_tokens: 160_000,
    cache_read_tokens: 40_000,
    output_tokens: 800,
  }), { antigravitySettings: { model: "gemini-2.5-pro", contextLimit: 2_000_000 } })), {
    tokens: 200_000,
    model: "gemini-2.5-pro",
    contextWindow: 2_000_000,
  });
});

test("Antigravity usage above 200k uses the one-million fallback while exactly 200k keeps the default", () => {
  const parseUsage = (inputTokens) => parseTranscriptLine("antigravity", JSON.stringify({
    type: "PLANNER_RESPONSE",
    model: "unknown-antigravity-model",
    input_tokens: inputTokens,
  }));
  assert.deepEqual(summary(parseUsage(200_001)), {
    tokens: 200_001,
    model: "unknown-antigravity-model",
    contextWindow: 1_000_000,
  });
  assert.deepEqual(summary(parseUsage(200_000)), {
    tokens: 200_000,
    model: "unknown-antigravity-model",
    contextWindow: 200_000,
  });
});

test("Claude context windows use model defaults, catalog overrides, and the actual local /context output", () => {
  assert.deepEqual(getProviderModelMetadata("claude", "claude-sonnet-4-5"), {
    model: "claude-sonnet-4-5",
    contextWindow: 200_000,
  });
  assert.deepEqual(getProviderModelMetadata("claude", "claude-sonnet-4-5", {
    modelCatalog: { "claude-sonnet-4-5": { context_window: 500_000 } },
  }), { model: "claude-sonnet-4-5", contextWindow: 500_000 });
  assert.deepEqual(getProviderModelMetadata("claude", "claude-opus-4-7", {
    claudeSettings: { model: "group/claude-opus-4-7[1m]" },
  }), { model: "claude-opus-4-7", contextWindow: 1_000_000 });
  const inferredClaude = parseTranscriptLine("claude", JSON.stringify({
    type: "assistant",
    message: { model: "claude-sonnet-4-5", usage: { input_tokens: 210_000, cache_read_input_tokens: 10_000 } },
  }));
  assert.deepEqual(summary(inferredClaude), { tokens: 220_000, model: "claude-sonnet-4-5", contextWindow: 1_000_000 });
  assert.equal(inferredClaude.contextWindowExplicit, undefined, "usage-based window inference is not marked explicit");

  const compactContext = parseClaudeContextOutput("⛁ ⛁ ⛀ claude-opus-4-7[1m] · 197k/1000k tokens (20%)");
  assert.deepEqual(summary(compactContext), { tokens: 197_000, model: "claude-opus-4-7[1m]", contextWindow: 1_000_000 });
  assert.equal(compactContext.contextWindowExplicit, true);
  assert.deepEqual(summary(parseClaudeContextOutput("**Tokens:** 76k / 200k (38%)")), {
    tokens: 76_000,
    model: null,
    contextWindow: 200_000,
  });

  const userCommand = {
    type: "user",
    message: {
      content: [{ type: "text", text: "<command-name>/context</command-name><local-command-stdout>⛁ ⛁ ⛀ claude-opus-4-7[1m] · 197k/1000k tokens (20%)</local-command-stdout>" }],
    },
  };
  const wrappedCommand = parseTranscriptLine("claude", JSON.stringify(userCommand));
  assert.deepEqual(summary(wrappedCommand), {
    tokens: 197_000,
    model: "claude-opus-4-7[1m]",
    contextWindow: 1_000_000,
  });
  assert.equal(wrappedCommand.contextWindowExplicit, true);
  assert.deepEqual(summary(parseTranscriptLine("claude", JSON.stringify({
    type: "system", subtype: "local_command", content: "**Tokens:** 76k / 200k (38%)",
  }))), { tokens: 76_000, model: null, contextWindow: 200_000 });
  assert.equal(parseTranscriptLine("claude", JSON.stringify({
    type: "user", message: { content: "That session used 197k/1000k tokens." },
  })), null);
  assert.equal(parseTranscriptLine("claude", JSON.stringify({
    type: "assistant", message: { content: "We may need 197k/1000k tokens later." },
  })), null);
});

test("Claude TUI polling skips covered terminals and keeps readings across partial and idle polls", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-context-tui-"));
  try {
    const home = root;
    const cwd = join(root, "project");
    const statePath = join(root, "cache", "state.json");
    const claudeRoot = join(home, ".claude");
    const sessionId = "session-fixture";
    const pid = 4321;
    const transcript = join(claudeRoot, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
    await mkdir(join(claudeRoot, "sessions"), { recursive: true });
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(join(claudeRoot, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd }));

    const live = [
      { address: "term-claude", state: "live", agent: "claude", cwd },
      { address: "remote/term-claude", state: "live", agent: "claude", cwd },
      { address: "term-dead", state: "dead", agent: "claude", cwd },
      { address: "term-shell", state: "live", agent: "shell", cwd },
    ];
    const commands = [];
    const runCommand = async (command, args) => {
      commands.push([command, [...args]]);
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: live }) };
      if (command === "hc" && args[0] === "get" && args[1] === "term-claude") {
        return { code: 0, stdout: JSON.stringify({ pid, foreground: { pid, cwd }, cwd }) };
      }
      return { code: 1, stdout: "", stderr: "not needed by fixture" };
    };

    const firstRow = JSON.stringify({
      type: "assistant",
      message: { model: "claude-sonnet-4-5", usage: { input_tokens: 210_000, cache_read_input_tokens: 10_000 } },
    });
    await writeFile(transcript, `${firstRow}\n`);

    const skipped = await collectTuiReadings({ home, statePath, runCommand, env: {}, skip: ["term-claude"] });
    assert.deepEqual(skipped, { readings: {} });
    assert.deepEqual(commands.map(([command, args]) => [command, args.slice(0, 2)]), [["hc", ["ls", "--json"]]]);

    commands.length = 0;
    const first = await collectTuiReadings({ home, statePath, runCommand, env: {} });
    assert.deepEqual(first.readings["term-claude"], { pct: 22, used: 220_000, window: 1_000_000 });
    assert.deepEqual(commands, [
      ["hc", ["ls", "--json"]],
      ["hc", ["get", "term-claude", "--json"]],
    ]);
    const firstCache = JSON.parse(await readFile(statePath, "utf8"));
    const fileState = Object.values(firstCache.files)[0];
    assert.equal(fileState.offset, Buffer.byteLength(`${firstRow}\n`));
    assert.deepEqual(fileState.reading, { tokens: 220_000, model: "claude-sonnet-4-5", contextWindow: 1_000_000 });

    const nextRow = JSON.stringify({
      type: "assistant",
      message: { model: "claude-sonnet-4-5", usage: { input_tokens: 250_000 } },
    });
    await appendFile(transcript, nextRow.slice(0, -1));
    const partial = await collectTuiReadings({ home, statePath, runCommand, env: {} });
    assert.deepEqual(partial.readings["term-claude"], first.readings["term-claude"]);
    assert.equal(Object.values(JSON.parse(await readFile(statePath, "utf8")).files)[0].offset, fileState.offset);

    await appendFile(transcript, "}\n");
    const completed = await collectTuiReadings({ home, statePath, runCommand, env: {} });
    assert.deepEqual(completed.readings["term-claude"], { pct: 25, used: 250_000, window: 1_000_000 });
    const idle = await collectTuiReadings({ home, statePath, runCommand, env: {} });
    assert.deepEqual(idle.readings, completed.readings);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude TUI polling loads a larger window from the local model capabilities catalog", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-claude-catalog-"));
  try {
    const cwd = join(home, "project");
    const configRoot = join(home, ".claude");
    const pid = 5321;
    const sessionId = "catalog-fixture";
    const transcript = join(configRoot, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
    await mkdir(cwd, { recursive: true });
    await mkdir(join(configRoot, "sessions"), { recursive: true });
    await mkdir(dirname(transcript), { recursive: true });
    await mkdir(join(configRoot, "cache"), { recursive: true });
    await writeFile(join(configRoot, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd }));
    await writeFile(join(configRoot, "cache", "model-capabilities.json"), JSON.stringify({
      models: [{ id: "claude-sonnet-4-5", max_input_tokens: 500_000, max_tokens: 8_000 }],
      timestamp: Date.now(),
    }));
    await writeFile(transcript, `${JSON.stringify({
      type: "assistant",
      message: { model: "claude-sonnet-4-5", usage: { input_tokens: 210_000, cache_read_input_tokens: 10_000 } },
    })}\n`);

    const terminals = [{ address: "term-catalog", state: "live", agent: "claude", cwd }];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ pid, foreground: { pid, cwd }, cwd }) };
      return { code: 1, stdout: "", stderr: "not needed by fixture" };
    };

    const result = await collectTuiReadings({
      home,
      statePath: join(home, "cache", "state.json"),
      env: {},
      runCommand,
    });
    assert.deepEqual(result.readings["term-catalog"], { pct: 44, used: 220_000, window: 500_000 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("incremental cache resets after inode replacement and truncate-in-place", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-context-rotation-"));
  try {
    const file = join(root, "session.jsonl");
    const replacement = join(root, "replacement.jsonl");
    const cache = {};
    const row = (tokens, padding = "") => JSON.stringify({
      type: "assistant",
      message: { model: "claude-sonnet-4-5", usage: { input_tokens: tokens } },
      padding,
    });

    const firstLine = row(50_000, "x".repeat(512));
    await writeFile(file, `${firstLine}\n`);
    const first = await readTranscriptIncrementally(file, "claude", cache);
    const firstStat = await stat(file);
    const firstOffset = Object.values(cache)[0].offset;
    assert.equal(first.tokens, 50_000);
    assert.equal(firstOffset, Buffer.byteLength(`${firstLine}\n`));

    const replacementLine = row(25_000);
    await writeFile(replacement, `${replacementLine}\n`);
    await rename(replacement, file);
    const replacementStat = await stat(file);
    assert.notDeepEqual([replacementStat.dev, replacementStat.ino], [firstStat.dev, firstStat.ino]);
    const replaced = await readTranscriptIncrementally(file, "claude", cache);
    const replacementOffset = Object.values(cache)[0].offset;
    assert.deepEqual(replaced, { tokens: 25_000, model: "claude-sonnet-4-5", contextWindow: 200_000 });
    assert.ok(replacementOffset < firstOffset, "the new shorter file must replace the old byte checkpoint");

    const truncatedLine = row(1);
    await writeFile(file, `${truncatedLine}\n`);
    const truncatedStat = await stat(file);
    assert.deepEqual([truncatedStat.dev, truncatedStat.ino], [replacementStat.dev, replacementStat.ino]);
    const truncated = await readTranscriptIncrementally(file, "claude", cache);
    const truncatedOffset = Object.values(cache)[0].offset;
    assert.deepEqual(truncated, { tokens: 1, model: "claude-sonnet-4-5", contextWindow: 200_000 });
    assert.ok(truncatedOffset < replacementOffset, "truncate-in-place must persist the shorter complete-line offset");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Codex turn-context window persists when a later token-count row omits it", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-context-codex-window-"));
  try {
    const file = join(root, "rollout.jsonl");
    const cache = {};
    await writeFile(file, [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4-codex", model_context_window: 272_000 } }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 38_000, total_tokens: 38_300 } } },
      }),
      "",
    ].join("\n"));

    assert.deepEqual(await readTranscriptIncrementally(file, "codex", cache), {
      tokens: 38_300,
      model: "gpt-5.4-codex",
      contextWindow: 272_000,
      contextWindowExplicit: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex fallback maps long indexed rollouts by session cwd and uses last-call token totals", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-codex-"));
  try {
    const codexRoot = join(home, ".codex");
    const now = Date.now();
    const date = new Date(now).toISOString().slice(0, 10).split("-").join("/");
    const sessionDir = join(codexRoot, "sessions", date);
    const cwdA = join(home, "project-a");
    const cwdB = join(home, "project-b");
    await Promise.all([
      mkdir(sessionDir, { recursive: true }),
      mkdir(cwdA, { recursive: true }),
      mkdir(cwdB, { recursive: true }),
    ]);

    const stamp = Math.floor(now).toString(16).padStart(12, "0");
    const idA = `${stamp}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`;
    const idB = `${stamp}-bbbb-bbbb-bbbb-bbbbbbbbbbbb`;
    const fileFor = (id) => join(sessionDir, `rollout-${new Date(now).toISOString().replace(/[:.]/g, "-")}-${id}.jsonl`);
    const rollout = (cwd, tokens) => [
      JSON.stringify({ type: "session_meta", payload: { cwd } }),
      JSON.stringify({ type: "user_message", payload: { text: "x".repeat(140 * 1024) } }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "turn_context", model: "gpt-5.4-codex", model_context_window: 272_000 },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 180_000, cached_input_tokens: 120_000, total_tokens: 181_000 },
            last_token_usage: { input_tokens: tokens, cached_input_tokens: Math.floor(tokens / 2), output_tokens: 400, total_tokens: tokens },
            model_context_window: 272_000,
          },
        },
      }),
      "",
    ].join("\n");
    await Promise.all([
      writeFile(fileFor(idA), rollout(cwdA, 28_000)),
      writeFile(fileFor(idB), rollout(cwdB, 56_000)),
      writeFile(join(codexRoot, "session_index.jsonl"), [
        JSON.stringify({ id: idA, updated_at: new Date(now).toISOString() }),
        JSON.stringify({ id: idB, updated_at: new Date(now).toISOString() }),
        "",
      ].join("\n")),
    ]);

    const terminals = [
      { address: "codex-a", state: "live", agent: "codex", cwd: cwdA, created_ms: now - 10_000 },
      { address: "codex-b", state: "live", agent: "codex", cwd: cwdB, created_ms: now - 10_000 },
    ];
    const commands = [];
    const runCommand = async (command, args) => {
      commands.push([command, [...args]]);
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") {
        const terminal = terminals.find((item) => item.address === args[1]);
        const pid = terminal.address === "codex-a" ? 1001 : 1002;
        return { code: 0, stdout: JSON.stringify({ pid, foreground: { pid, cwd: terminal.cwd }, cwd: terminal.cwd }) };
      }
      if (command === "lsof") return { code: 1, stdout: "", stderr: "not currently open" };
      return { code: 1, stdout: "", stderr: "not needed by fixture" };
    };

    const result = await collectTuiReadings({
      home,
      statePath: join(home, "cache", "state.json"),
      env: {},
      runCommand,
    });
    const direct = await collectTuiReadings({
      home,
      statePath: join(home, "cache", "direct.json"),
      env: {},
      runCommand: async (command, args) => command === "lsof"
        ? { code: 0, stdout: `p${args[2]}\nn${fileFor(args[2] === "1001" ? idA : idB)}\n`, stderr: "" }
        : runCommand(command, args),
    });
    assert.deepEqual(direct.readings, {
      "codex-a": { pct: 10.3, used: 28_000, window: 272_000 },
      "codex-b": { pct: 20.6, used: 56_000, window: 272_000 },
    }, "explicitly opened rollout paths should parse independently of the fallback index");
    const cache = await readFile(join(home, "cache", "state.json"), "utf8").catch(() => "<missing>");
    assert.deepEqual(result.readings, {
      "codex-a": { pct: 10.3, used: 28_000, window: 272_000 },
      "codex-b": { pct: 20.6, used: 56_000, window: 272_000 },
    }, `collector commands: ${JSON.stringify(commands)}; cache: ${cache}`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex fallback selects the latest relevant session and refuses an ambiguous same-cwd pair", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-codex-latest-"));
  try {
    const cwd = join(home, "project");
    const codexRoot = join(home, ".codex");
    const now = Date.now();
    await mkdir(cwd, { recursive: true });
    const sessions = [
      { at: now - 30_000, suffix: "1111", tokens: 10_000 },
      { at: now - 5_000, suffix: "2222", tokens: 30_000 },
    ];
    const indexRows = [];
    for (const session of sessions) {
      const id = `${Math.floor(session.at).toString(16).padStart(12, "0")}-${session.suffix}-aaaa-bbbb-cccccccccccc`;
      const day = new Date(session.at).toISOString().slice(0, 10).split("-").join("/");
      const directory = join(codexRoot, "sessions", day);
      const file = join(directory, `rollout-${new Date(session.at).toISOString().replace(/[:.]/g, "-")}-${id}.jsonl`);
      await mkdir(directory, { recursive: true });
      await writeFile(file, [
        JSON.stringify({ type: "session_meta", payload: { cwd } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { input_tokens: session.tokens, total_tokens: session.tokens }, model_context_window: 200_000 } },
        }),
        "",
      ].join("\n"));
      await utimes(file, session.at / 1000, session.at / 1000);
      indexRows.push(JSON.stringify({ id, updated_at: new Date(session.at).toISOString() }));
    }
    const indexPath = join(codexRoot, "session_index.jsonl");
    await writeFile(indexPath, `${indexRows.join("\n")}\n`);

    let terminals = [{ address: "codex-single", state: "live", agent: "codex", cwd, created_ms: now - 20_000 }];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") {
        const terminal = terminals.find((item) => item.address === args[1]);
        const pid = args[1].endsWith("b") ? 1002 : 1001;
        return { code: 0, stdout: JSON.stringify({ pid, foreground: { pid, cwd }, cwd }) };
      }
      if (command === "lsof") return { code: 1, stdout: "", stderr: "no open rollout" };
      return { code: 1, stdout: "", stderr: "not needed by fixture" };
    };
    const statePath = join(home, "cache", "state.json");
    const selected = await collectTuiReadings({ home, statePath, env: {}, runCommand });
    assert.deepEqual(selected.readings, { "codex-single": { pct: 15, used: 30_000, window: 200_000 } });

    await writeFile(indexPath, `${indexRows[1]}\n`);
    terminals = [
      { address: "codex-live-a", state: "live", agent: "codex", cwd, created_ms: now - 20_000 },
      { address: "codex-live-b", state: "live", agent: "codex", cwd, created_ms: now - 20_000 },
    ];
    const ambiguous = await collectTuiReadings({ home, statePath: join(home, "cache", "ambiguous.json"), env: {}, runCommand });
    assert.deepEqual(ambiguous.readings, {}, "one cwd-matched session must not be claimed by two live terminals");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Antigravity resumes the cached cwd transcript without requiring a fresh conversation DB", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-context-antigravity-"));
  try {
    const cwd = join(home, "project");
    const profileRoot = join(home, ".gemini");
    const id = "11111111-2222-3333-4444-555555555555";
    const transcript = join(profileRoot, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    const pid = 9876;
    await mkdir(cwd, { recursive: true });
    await mkdir(dirname(transcript), { recursive: true });
    await mkdir(join(profileRoot, "cache"), { recursive: true });
    await writeFile(join(profileRoot, "cache", "last_conversations.json"), JSON.stringify({ [cwd]: id }));
    await writeFile(join(profileRoot, "settings.json"), JSON.stringify({ model: "gemini-2.5-pro", contextLimit: 1_000_000 }));
    await writeFile(transcript, `${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 160_000, cache_read_tokens: 40_000, output_tokens: 800 })}\n`);
    const terminals = [{ address: "agy-resumed", state: "live", agent: "agy", cwd, created_ms: Date.now() }];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ pid, foreground: { pid, cwd }, cwd }) };
      if (command === "lsof") return { code: 1, stdout: "", stderr: "database is not open" };
      return { code: 1, stdout: "", stderr: "not needed by fixture" };
    };

    const result = await collectTuiReadings({ home, statePath: join(home, "cache", "state.json"), env: {}, runCommand });
    assert.deepEqual(result.readings, { "agy-resumed": { pct: 20, used: 200_000, window: 1_000_000 } });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

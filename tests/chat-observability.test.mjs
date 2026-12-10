import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ContextPublisher, CONTEXT_SHARED } from "../mods/chat/context-publish.js";
import { contextFor, contextPresentation } from "../mods/wb-agents/context.js";

const root = new URL("../", import.meta.url);
const storeSource = await readFile(new URL("mods/chat/store.js", root), "utf8");
const chromeSource = await readFile(new URL("mods/chat/chrome.js", root), "utf8");
const chatSource = await readFile(new URL("mods/chat/main.js", root), "utf8");
const agentsSource = await readFile(new URL("mods/wb-agents/main.js", root), "utf8");

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected source marker after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

function storeHarness() {
  const emptyState = block(storeSource, "export const EMPTY_STATE = {", "\nexport class Store {").replace("export const", "const");
  const storeClass = block(storeSource, "export class Store {", "\n}").replace("export class", "class") + "\n}";
  return new Function("typedText", `${emptyState}\n${storeClass}\nreturn { Store, EMPTY_STATE };`)(() => "");
}

function chatHarness() {
  const chatClass = block(chatSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump")
    .replace("export default", "") + "\n}";
  return new Function("View", `${chatClass}\nreturn HerdrChat;`)(class View {});
}

class FakeElement {
  constructor(kind = "element") {
    this.kind = kind;
    this.nodes = [];
  }
  id(value) { this.idValue = value; return this; }
  size(value) { this.sizeValue = value; return this; }
  h(value) { this.height = value; return this; }
  w(value) { this.width = value; return this; }
  px(value) { this.paddingX = value; return this; }
  pl(value) { this.paddingLeft = value; return this; }
  gap(value) { this.gapValue = value; return this; }
  items_center() { return this; }
  rounded(value) { this.radius = value; return this; }
  text_size(value) { this.textSize = value; return this; }
  text_color(value) { this.color = value; return this; }
  flex_none() { return this; }
  flex_1() { return this; }
  min_w(value) { this.minWidth = value; return this; }
  max_w(value) { this.maxWidth = value; return this; }
  truncate() { return this; }
  whitespace_nowrap() { return this; }
  overflow_hidden() { return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  h_full() { return this; }
  w_full() { return this; }
  text_right() { return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

const makeElement = (kind) => () => new FakeElement(kind);
const textIn = (node) => typeof node === "string"
  ? node
  : node?.nodes?.map(textIn).join("") ?? "";

function footerHarness() {
  const statusWidth = block(chromeSource, "const STATUS_MAX = 28;", "function ring(");
  const ring = block(chromeSource, "function ring(", "function chipEl(");
  const chipHelpers = block(chromeSource, "function chipEl(", "function surface(");
  const footer = block(chromeSource, "export function footerTier(", "function statusesPopover(")
    .replaceAll("export function", "function");
  const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
  const providerIcon = (providerId, size) => Object.assign(new FakeElement("provider"), { providerId, size });
  return new Function(
    "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money",
    "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "statusesPopover",
    `${statusWidth}\n${ring}\n${chipHelpers}\n${footer}\nreturn { footerControls, footerTier };`,
  )(
    makeElement("div"), makeElement("svg"), makeElement("v_flex"), makeElement("h_flex"), {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open() { return this; }, on_open_change() { return this; },
        trigger(value) { this.triggerNode = value; return this; }, content(value) { this.contentNode = value; return this; },
      }),
    }, "chat", (color, opacity) => ({ color, opacity }), String, icon, String, providerIcon,
    (value) => value, (parts) => parts.map((part) => part.text ?? "").join(""), (value) => value,
    (value) => value, () => ({}), () => [], () => new FakeElement("statuses"),
  );
}

function footerView({ width, percent = 84.99, telemetry = null, statuses = [], thinkingLevels = [] } = {}) {
  return {
    store: {
      state: {
        model: { name: "Codex", contextWindow: 200_000 },
        capabilities: {
          thinkingLevels,
          serviceTiers: [{ id: "default", label: "Standard" }, { id: "fast", label: "Fast" }],
          permissionModes: [{ id: "ask", label: "Ask" }],
          extensionUi: true,
        },
        serviceTier: "fast",
        permissionMode: "ask",
        usage: { percent, contextTokens: 169_980, contextWindow: 200_000, cost: null },
        telemetry,
      },
    },
    providerId: () => "codex",
    providerName: () => "Codex",
    control() {},
    visibleStatuses: () => statuses,
    hiddenStatuses: () => [],
  };
}

function loadAgentsClass(ports = {}) {
  const bindings = {
    View: class {},
    props: () => null,
    checking: () => false,
    terminals: () => [],
    panes: () => [],
    focused: () => null,
    spaces: () => [],
    run() {},
    theme: () => ({}),
    shared: () => ({}),
    setShared() {},
    setAgentOrder() {},
    openOverlay() {},
    closeOverlay() {},
    window: () => null,
    layout: () => ({}),
    appHome: () => "/app",
    exec: async () => ({ code: 1, stdout: "" }),
    routeSubagentClick: () => null,
    contextFor,
    contextPercent: (reading) => reading?.pct ?? null,
    contextPresentation,
    contextTerminals: () => [],
    supportedProviderForTerminal: () => null,
    localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    div: makeElement("div"),
    h_flex: makeElement("h_flex"),
    ...ports,
  };
  const body = agentsSource
    .replace(/^import[^\n]*;\n/gm, "")
    .replace("export default class Agents", "class Agents");
  return new Function(...Object.keys(bindings), `${body}\nreturn Agents;`)(...Object.values(bindings));
}

test("shared context publishes live and exact telemetry and cleans it up with the chat", () => {
  let shared = {};
  let now = 100;
  const publisher = new ContextPublisher({
    chatId: "chat-observability",
    readShared: (key) => { assert.equal(key, CONTEXT_SHARED); return shared; },
    setShared: (key, value) => { assert.equal(key, CONTEXT_SHARED); shared = value; },
    now: () => now,
  });
  const usage = { percent: 85, contextTokens: 170_000, contextWindow: 200_000 };
  const live = { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true };

  assert.equal(publisher.publish({ usage, telemetry: live, terminalAddress: "host-observability" }), true);
  assert.deepEqual(shared["host-observability"], {
    pct: 85, used: 170_000, window: 200_000, updatedAt: 100,
    rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true,
  });
  assert.strictEqual(contextFor({ shared, address: "host-observability", chatId: "chat-observability", now }), shared["host-observability"]);

  now = 200;
  const settled = { rate: 58, rateEstimated: false, ttftMs: 920, cacheHitPct: 68, outputTokens: 340, streaming: false };
  assert.equal(publisher.publish({ usage, telemetry: settled, terminalAddress: "host-observability" }), true);
  assert.equal(shared["chat:chat-observability"].rate, 58);
  assert.equal(shared["chat:chat-observability"].streaming, false);
  assert.equal(shared["chat:chat-observability"].outputTokens, 340);
  assert.equal(shared["chat:chat-observability"].updatedAt, 200);

  now = 300;
  assert.equal(publisher.publish({ usage, telemetry: { streaming: true }, terminalAddress: "host-observability" }), true);
  assert.deepEqual(shared["host-observability"], {
    pct: 85, used: 170_000, window: 200_000, updatedAt: 300, streaming: true,
  }, "a new turn clears the prior turn's rate, TTFT, and cache figures");
  now = 400;
  assert.equal(publisher.publish({ usage, telemetry: { rate: 0, rateEstimated: false, streaming: true }, terminalAddress: "host-observability" }), true);
  assert.equal(shared["host-observability"].rate, 0, "zero throughput is a real telemetry value");

  publisher.close();
  assert.deepEqual(shared, {});
});

test("rate-only shared telemetry is visible to another agents pane", () => {
  let shared = {};
  const publisher = new ContextPublisher({
    chatId: "chat-rate-only",
    readShared: () => shared,
    setShared: (_key, value) => { shared = value; },
    now: () => 500,
  });
  assert.equal(publisher.publish({ telemetry: { rate: 0, rateEstimated: false, streaming: true }, terminalAddress: "host-rate-only" }), true);
  const reading = contextFor({ shared, address: "host-rate-only", chatId: "chat-rate-only", now: 500 });
  assert.equal(reading.rate, 0);
  assert.match(contextPresentation(reading).tooltip, /0 tok\/s/);
  const combined = contextFor({
    shared: { "host-rate-only": { ...reading, pct: null, used: null, window: null } },
    tui: { "host-rate-only": { pct: 30, used: 60_000, window: 200_000 } },
    address: "host-rate-only",
    now: 500,
  });
  assert.equal(contextPresentation(combined).percent, 30, "rate-only shared data keeps the local context meter visible");
  assert.equal(combined.rate, 0);
  publisher.close();
  assert.deepEqual(shared, {});
});

test("Store merges telemetry patches within a turn and clears the previous turn on streaming start", () => {
  const { Store } = storeHarness();
  const store = new Store();
  store.snapshot({ seq: 1, state: { telemetry: { rate: 58, rateEstimated: false, ttftMs: 800, cacheHitPct: 50, streaming: false } }, items: [] });

  assert.equal(store.patch({ seq: 2, state: { telemetry: { streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { streaming: true });
  assert.equal(store.patch({ seq: 3, state: { telemetry: { rate: 42, rateEstimated: true, streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { rate: 42, rateEstimated: true, streaming: true });
  assert.equal(store.patch({ seq: 4, state: { telemetry: { ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true });
  assert.equal(store.patch({ seq: 5, state: { telemetry: { streaming: false } } }), true);
  assert.deepEqual(store.state.telemetry, { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: false });
  assert.equal(store.patch({ seq: 6, state: { telemetry: { streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { streaming: true }, "a subsequent turn starts with no stale values");
  assert.equal(store.patch({ seq: 7, state: { telemetry: { rate: 0, rateEstimated: false, streaming: true } } }), true);
  assert.equal(store.state.telemetry.rate, 0);
});

test("chat publishes telemetry with usage and the current host address", () => {
  const Chat = chatHarness();
  const chat = Object.create(Chat.prototype);
  const payloads = [];
  chat.store = { state: { usage: { percent: 40 }, model: { contextWindow: 200_000 }, telemetry: { rate: 42, rateEstimated: true, streaming: true } } };
  chat.contextPublisher = { publish: (payload) => payloads.push(payload) };
  chat.contextHostAddress = "host-current";
  chat.publishContext();
  assert.deepEqual(payloads, [{
    usage: { percent: 40 }, model: { contextWindow: 200_000 }, terminalAddress: "host-current",
    telemetry: { rate: 42, rateEstimated: true, streaming: true },
  }]);
});

test("footer renders compact rates with context details while preserving tier and permission chips", () => {
  const { footerControls, footerTier } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", blocked: "blocked", ansi1: "alert" };
  const telemetry = { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, streaming: true };

  for (const [width, tier] of [[500, "md"], [600, "full"]]) {
    const view = footerView({ width, telemetry: { ...telemetry, outputTokens: 310 }, thinkingLevels: ["default"] });
    const rendered = footerControls(view, theme, { width });
    const context = rendered.nodes.find((node) => node?.idValue === "chip-context");
    assert.equal(footerTier(width), tier);
    assert.ok(context, `${tier} should show the context chip`);
    assert.match(textIn(context), /~42 tok\/s/);
    assert.match(context.tooltipText, /169980 \/ 200000 tokens/);
    assert.match(context.tooltipText, /~42 tok\/s/);
    assert.match(context.tooltipText, /TTFT 920 ms/);
    assert.match(context.tooltipText, /Cache 68%/);
    assert.match(context.tooltipText, /Output 310 tokens/);
    assert.ok(view.footerChips.includes("serviceTier"));
    assert.ok(view.footerChips.includes("permission"));
    assert.ok(rendered.nodes.some((node) => node?.idValue === "chip-thinking"));
  }

  const narrowView = footerView({ width: 250, telemetry });
  const narrow = footerControls(narrowView, theme, { width: 250 });
  const context = narrow.nodes.find((node) => node?.idValue === "chip-context");
  assert.ok(context, "the existing context meter remains available in narrow layouts");
  assert.doesNotMatch(textIn(context), /tok\/s/, "rate text hides in xs/sm layouts");
  assert.ok(narrowView.footerChips.includes("serviceTier"));
  assert.ok(narrowView.footerChips.includes("permission"));

  const crowdedView = footerView({ width: 400, telemetry: { ...telemetry, outputTokens: 310 }, thinkingLevels: ["default"] });
  const crowded = footerControls(crowdedView, theme, { width: 400 });
  const crowdedContext = crowded.nodes.find((node) => node?.idValue === "chip-context");
  assert.doesNotMatch(textIn(crowdedContext), /tok\/s/, "a crowded md footer hides only the inline rate");
  assert.match(crowdedContext.tooltipText, /~42 tok\/s/, "the rate remains in the tooltip when the label is hidden");
  assert.ok(crowdedView.footerChips.includes("serviceTier"));
  assert.ok(crowdedView.footerChips.includes("permission"));

  const tokensOnlyView = footerView({ width: 500, percent: null });
  tokensOnlyView.store.state.model.contextWindow = null;
  tokensOnlyView.store.state.usage.contextWindow = null;
  const tokensOnly = footerControls(tokensOnlyView, theme, { width: 500 });
  assert.equal(tokensOnly.nodes.some((node) => node?.idValue === "chip-context"), false, "token counts alone do not create a blank context chip");
});

test("context rate reserves md footer room and the compact warning begins at 85 percent", () => {
  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", blocked: "blocked", ansi1: "alert" };
  const statuses = [{ key: "queue", text: "x".repeat(14), spans: [{ text: "x".repeat(14) }] }];
  const render = (telemetry, percent) => {
    const view = footerView({ width: 500, telemetry, percent, statuses });
    footerControls(view, theme, { width: 500 });
    return view;
  };
  const withoutRate = render(null, 84.99);
  const withRate = render({ rate: 58, rateEstimated: false, streaming: false }, 84.99);
  assert.deepEqual(withoutRate.footerStatuses.shown, ["queue"]);
  assert.deepEqual(withRate.footerStatuses.shown, [], "the speed label is included in the reserved left width");

  const before = footerControls(footerView({ width: 400, percent: 84.99 }), theme, { width: 400 })
    .nodes.find((node) => node?.idValue === "chip-context");
  const atLimit = footerControls(footerView({ width: 400, percent: 85 }), theme, { width: 400 })
    .nodes.find((node) => node?.idValue === "chip-context");
  const beforeRing = before.nodes.find((node) => node?.kind === "svg");
  const alertRing = atLimit.nodes.find((node) => node?.kind === "svg");
  assert.equal(beforeRing.color, theme.blocked);
  assert.equal(alertRing.color, theme.ansi1);
  assert.doesNotMatch(before.tooltipText, /\/compact/);
  assert.match(atLimit.tooltipText, /\/compact/);

  const zero = footerControls(footerView({ width: 400, percent: 50, telemetry: { rate: 0, rateEstimated: false } }), theme, { width: 400 })
    .nodes.find((node) => node?.idValue === "chip-context");
  assert.match(textIn(zero), /0 tok\/s/);
  const exact = footerControls(footerView({ width: 600, percent: 50, telemetry: { rate: 58, rateEstimated: false } }), theme, { width: 600 })
    .nodes.find((node) => node?.idValue === "chip-context");
  assert.match(textIn(exact), /58 tok\/s/);
  assert.doesNotMatch(textIn(exact), /~58 tok\/s/);
});

test("agent context rows show a rate without changing meter height and include telemetry in the tooltip", () => {
  const Agents = loadAgentsClass();
  const agents = new Agents();
  const theme = { dim: "dim", working: "working", blocked: "blocked", border: "border" };
  const reading = { pct: 85, used: 170_000, window: 200_000, rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true };

  const meter = agents.contextMeter(theme, reading, "context-agent", 25);
  assert.equal(meter.height, 8);
  assert.match(textIn(meter), /~42\/s/);
  assert.match(meter.tooltipText, /TTFT 920 ms/);
  assert.match(meter.tooltipText, /Cache 68%/);
  assert.match(meter.tooltipText, /Output 310 tokens/);
  assert.match(meter.tooltipText, /Streaming/);
  assert.match(meter.tooltipText, /\/compact/);
  assert.equal(meter.nodes.at(-1).color, theme.blocked, "streaming telemetry keeps the context warning color");

  const idleMeter = agents.contextMeter(theme, { ...reading, streaming: false }, "context-agent-idle", 25);
  assert.equal(idleMeter.height, 8);
  assert.match(textIn(idleMeter), /85%/, "idle rows return to the context percentage label");
  assert.doesNotMatch(textIn(idleMeter), /~42\/s/, "idle rows do not keep the streaming rate label");
  assert.match(idleMeter.tooltipText, /~42 tok\/s/, "the tooltip retains the last rate");
  assert.match(idleMeter.tooltipText, /TTFT 920 ms/);
  assert.match(idleMeter.tooltipText, /Cache 68%/);
  assert.match(idleMeter.tooltipText, /Output 310 tokens/);
  assert.match(idleMeter.tooltipText, /\/compact/);
  assert.equal(idleMeter.nodes.at(-1).color, theme.blocked, "idle context warning color is unchanged");

  const rateOnly = agents.contextMeter(theme, { rate: 0, rateEstimated: false, streaming: false }, "context-rate-only", 25);
  assert.ok(rateOnly, "a live speed can render before a context percentage is available");
  assert.equal(rateOnly.height, 8);
  assert.match(textIn(rateOnly), /0\/s/);
});

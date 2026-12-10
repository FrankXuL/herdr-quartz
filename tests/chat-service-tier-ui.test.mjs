import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const storeSource = await readFile(new URL("mods/chat/store.js", root), "utf8");
const chromeSource = await readFile(new URL("mods/chat/chrome.js", root), "utf8");
const mainSource = await readFile(new URL("mods/chat/main.js", root), "utf8");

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

function textIn(node) {
  if (typeof node === "string") return node;
  return node?.nodes?.map(textIn).join("") ?? "";
}

class FakeElement {
  constructor(kind = "element") {
    this.kind = kind;
    this.nodes = [];
  }

  id(value) { this.idValue = value; return this; }
  h(value) { this.height = value; return this; }
  px(value) { this.paddingX = value; return this; }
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
  overflow_hidden() { return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function footerHarness() {
  const statusWidth = block(chromeSource, "const STATUS_MAX = 28;", "function ring(");
  const chipHelpers = block(chromeSource, "function chipEl(", "function surface(");
  const footer = block(chromeSource, "export function footerTier(", "function statusesPopover(")
    .replaceAll("export function", "function");
  const makeElement = (kind) => () => new FakeElement(kind);
  const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
  const providerIcon = (providerId, size) => Object.assign(new FakeElement("provider"), { providerId, size });
  const built = new Function(
    "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money",
    "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "statusesPopover",
    `${statusWidth}\n${chipHelpers}\n${footer}\nreturn { footerControls, footerTier };`,
  )(
    makeElement("div"), makeElement("svg"), makeElement("v_flex"), makeElement("h_flex"), {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open() { return this; }, on_open_change() { return this; }, trigger() { return this; }, content() { return this; },
      }),
    }, "chat",
    () => "alpha", () => "", icon, () => "", providerIcon, () => "", () => "", () => ({}),
    (text) => text, () => ({}), () => [], () => new FakeElement("statuses"),
  );
  return built;
}

function mainHarness() {
  const chatClass = block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump").replace("export default", "") + "\n}";
  class PickerHarness {
    constructor(kind, title, items, onChoose, options) {
      Object.assign(this, { kind, title, items, onChoose, options });
    }
    choose(value, cx) { this.onChoose(this.items.find((item) => item.value === value), cx); }
  }
  const Chat = new Function("View", "Picker", `${chatClass}\nreturn HerdrChat;`)(class View {}, PickerHarness);
  return Chat;
}

function chatFixture({ serviceTiers, serviceTier = "default", commands = [{ name: "fast", handler: "client" }] } = {}) {
  const Chat = mainHarness();
  const calls = [];
  const opened = [];
  const flashes = [];
  const chat = new Chat();
  chat.store = { state: { serviceTier, capabilities: { serviceTiers }, commands } };
  chat.composer = {
    value: "/fast",
    chips: [],
    delegationTarget() { return null; },
    message() { return this.value; },
    clear() { this.value = ""; },
  };
  chat.commandList = () => chat.store.state.commands;
  chat.timeline = { toBottom() {} };
  chat.fire = (op, args) => calls.push([op, args]);
  chat.flash = (text) => flashes.push(text);
  chat.startHandoff = (...args) => calls.push(["handoff", ...args]);
  chat.log = (text) => calls.push(["log", text]);
  chat.debug = { mark() {} };
  chat.openPicker = (picker) => { opened.push(picker); chat.picker = picker; };
  chat.closePicker = () => { chat.picker = null; };
  return { chat, calls, opened, flashes, cx: { notify() {} } };
}

const serviceTiers = [
  { id: "default", label: "Standard", description: "Standard speed" },
  { id: "fast", label: "Fast", description: "Prioritize response speed" },
];

test("Store starts with the standard service tier and accepts host snapshots and patches", () => {
  const { Store } = storeHarness();
  const store = new Store();
  assert.equal(store.state.serviceTier, null);

  store.snapshot({ seq: 1, state: { serviceTier: "fast" }, items: [] });
  assert.equal(store.state.serviceTier, "fast");
  assert.equal(store.patch({ seq: 2, state: { serviceTier: null } }), true);
  assert.equal(store.state.serviceTier, null);
});

test("footer renders a compact service tier chip at every width and hides it without an extra tier", () => {
  const { footerControls, footerTier } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim" };
  for (const [width, expected] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const provider = expected === "sm" ? "pi" : "codex";
    const view = {
      store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers }, serviceTier: "fast" } },
      providerId: () => provider,
      providerName: () => provider,
      control: (name) => { view.lastControl = name; },
      visibleStatuses: () => [],
      hiddenStatuses: () => [],
    };
    const rendered = footerControls(view, theme, { width });
    const chip = rendered.nodes.find((child) => child?.idValue === "chip-service-tier");

    assert.equal(footerTier(width), expected);
    assert.ok(chip, `${expected} layout should include the service tier chip`);
    assert.equal(chip.color, theme.foreground, `${expected} active tier should be highlighted`);
    assert.equal(chip.background, theme.hover, `${expected} active tier should have an active background`);
    assert.equal(chip.nodes.find((node) => node?.kind === "icon")?.iconName, "cpu");
    const labelVisible = expected === "md" || expected === "full";
    assert.equal(textIn(chip).includes("Fast"), labelVisible, `${expected} uses the expected compact label`);
    assert.equal(chip.nodes.length, labelVisible ? 3 : 1, `${expected} omits label and chevron nodes on compact layouts`);
    assert.match(chip.tooltipText, /Prioritize response speed/);
    assert.match(chip.tooltipText, /\/fast/);
    chip.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:serviceTier");
    const modelChip = rendered.nodes.find((node) => node?.idValue === "chip-model");
    assert.equal(modelChip.nodes.find((node) => node?.kind === "provider")?.providerId, provider);
  }

  const view = {
    store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers: [serviceTiers[0]] }, serviceTier: "default" } },
    providerId: () => "codex",
    providerName: () => "Codex",
    control() {},
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
  };
  const rendered = footerControls(view, theme, { width: 600 });
  assert.equal(rendered.nodes.some((child) => child?.idValue === "chip-service-tier"), false);
  assert.equal(view.footerChips.includes("serviceTier"), false);
});

test("an empty service tier description falls back to a useful tooltip label", () => {
  const { footerControls } = footerHarness();
  const view = {
    store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers: [serviceTiers[0], { ...serviceTiers[1], description: "" }] }, serviceTier: "fast" } },
    providerId: () => "pi",
    providerName: () => "Pi",
    control() {},
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
  };
  const rendered = footerControls(view, { foreground: "fg", muted: "muted", hover: "hover", dim: "dim" }, { width: 600 });
  const chip = rendered.nodes.find((child) => child?.idValue === "chip-service-tier");
  assert.match(chip.tooltipText, /Fast service tier/);
});

test("service tier chip reserves footer status space at the same width", () => {
  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim" };
  const longText = "x".repeat(28);
  const statuses = [
    { key: "one", text: longText, spans: [{ text: longText }] },
    { key: "two", text: longText, spans: [{ text: longText }] },
  ];
  const render = (tiers) => {
    const view = {
      store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers: tiers, extensionUi: true }, serviceTier: "default" } },
      providerId: () => "codex",
      providerName: () => "Codex",
      control() {},
      visibleStatuses: () => statuses,
      hiddenStatuses: () => [],
    };
    footerControls(view, theme, { width: 600 });
    return view;
  };
  const base = render([]);
  const tiered = render(serviceTiers);
  assert.deepEqual(base.footerStatuses.shown, ["one", "two"]);
  assert.deepEqual(tiered.footerStatuses.shown, ["one"]);
  assert.equal(tiered.footerStatuses.extra, 1);
});

test("slash command send routes /fast through the local client command handler", () => {
  const { chat, calls, opened, cx } = chatFixture({ serviceTiers });
  chat.send(cx);
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, [["set_service_tier", { tier: "fast" }]]);
});

test("/fast accepts on, off, default, and supported tier ids while reporting unsupported tiers", () => {
  const { chat, calls, flashes, cx } = chatFixture({ serviceTiers });
  chat.clientCommand("fast", "on", cx);
  chat.clientCommand("fast", "off", cx);
  chat.clientCommand("fast", "default", cx);
  chat.clientCommand("fast", "fast", cx);
  chat.clientCommand("fast", "turbo", cx);

  assert.deepEqual(calls, [
    ["set_service_tier", { tier: "fast" }],
    ["set_service_tier", { tier: "default" }],
    ["set_service_tier", { tier: "default" }],
    ["set_service_tier", { tier: "fast" }],
  ]);
  assert.match(flashes.at(-1) ?? "", /turbo/);
});

test("/fast on prefers the tier whose id is fast even when another accelerated tier comes first", () => {
  const orderedTiers = [
    serviceTiers[0],
    { id: "flex", label: "Flex", description: "Balanced" },
    serviceTiers[1],
  ];
  const { chat, calls, cx } = chatFixture({ serviceTiers: orderedTiers });
  chat.clientCommand("fast", "on", cx);
  assert.deepEqual(calls, [["set_service_tier", { tier: "fast" }]]);
});

test("/fast without an argument opens a picker when several accelerated tiers are advertised", () => {
  const tiers = [...serviceTiers, { id: "turbo", label: "Turbo", description: "Use the highest speed" }];
  const { chat, calls, opened, cx } = chatFixture({ serviceTiers: tiers });
  chat.clientCommand("fast", "", cx);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.kind, "serviceTier");
  assert.deepEqual(opened[0]?.items?.map((item) => item.value) ?? [], ["default", "fast", "turbo"]);
  opened[0]?.choose?.("turbo", cx);
  assert.deepEqual(calls, [["set_service_tier", { tier: "turbo" }]]);
});

test("the footer control enters the same direct-toggle or picker behavior", () => {
  const { chat, calls, opened, cx } = chatFixture({ serviceTiers });
  chat.control("chip:serviceTier", cx);
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, [["set_service_tier", { tier: "fast" }]]);

  const multi = chatFixture({ serviceTiers: [...serviceTiers, { id: "turbo", label: "Turbo" }] });
  multi.chat.control("chip:serviceTier", multi.cx);
  assert.equal(multi.opened[0]?.kind, "serviceTier");
});

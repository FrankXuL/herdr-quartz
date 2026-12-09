import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { captureInventory } from "../mods/wb-session-restore/inventory.js";

const panelSource = await readFile(new URL("../mods/wb-session-restore/main.js", import.meta.url), "utf8");

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.events = {}; }
  id(value) { this.key = value; return this; }
  child(value) { this.children.push(value); return this; }
  when(condition, render) { if (condition) render(this); return this; }
  on_click(callback) { this.events.click = callback; return this; }
  on_mouse_down(_button, callback) { this.events.mouseDown = callback; return this; }
  hover() { return this; }
}

const chainMethods = [
  "bg", "border_1", "border_color", "cursor_pointer", "flex_none", "gap", "h", "items_center",
  "items_end", "justify_center", "max_w", "min_w", "pb", "px", "py", "rounded_full", "shadow_lg",
  "size", "text_color", "text_size", "truncate", "w_full",
];

function element(tag) {
  const value = new Element(tag);
  for (const method of chainMethods) value[method] = () => value;
  return value;
}

function findById(value, id) {
  if (!value || typeof value !== "object") return null;
  if (value.key === id) return value;
  for (const child of value.children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function loadPanel(overrides = {}, { forceSharedFallback = false } = {}) {
  let source = panelSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class SessionRestore extends View", "class SessionRestore extends View");
  if (forceSharedFallback) source = source.replace("const store = globalThis.localStorage;", "const store = undefined;");
  const names = ["View", "div", "svg", "h_flex", "appHome", "checking", "exec", "hc", "machines", "panes",
    "readTextFile", "run", "setShared", "shared", "spaces", "terminals", "theme", "captureInventory",
    "createSessionRestoreDriver", "SNAPSHOT_INTERVAL_MS"];
  let driver;
  let driverApi;
  const calls = [];
  let autoRestore = false;
  const sharedValues = new Map();
  const api = {
    View: class View {},
    div: () => element("div"), svg: () => element("svg"), h_flex: () => element("h_flex"),
    appHome: () => "/app", checking: () => false, exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }), machines: () => [], panes: () => [],
    readTextFile: async () => null, run: () => null,
    setShared: (key, value) => { sharedValues.set(key, value); return null; },
    shared: (key) => sharedValues.get(key) ?? null,
    spaces: () => [], terminals: () => [], theme: () => ({ accent: "accent", background: "background", border: "border", foreground: "foreground", hover: "hover", muted: "muted", popover: "popover", raised: "raised", ansi1: "error" }),
    captureInventory,
    createSessionRestoreDriver: (input) => {
      driverApi = input;
      return driver = {
      get autoRestoreEnabled() { return autoRestore; },
      get busy() { return false; },
      get lastError() { return null; },
      get state() { return null; },
      async start() { calls.push("start"); return { ready: true }; },
      async tick() { calls.push("tick"); return { ready: true }; },
      async setAutoRestore(enabled) {
        calls.push(["auto", enabled]);
        if (enabled) driverApi.localStorage.setItem("wb-session-restore.auto", "1");
        else driverApi.localStorage.removeItem("wb-session-restore.auto");
        autoRestore = enabled;
      },
      async restore() { calls.push("restore"); return { ok: true }; },
      async ignore() { calls.push("ignore"); return { ok: true }; },
      dispose() { calls.push("dispose"); },
      };
    },
    SNAPSHOT_INTERVAL_MS: 15_000,
    ...overrides,
  };
  const loaded = new Function(...names, `${source}\nreturn SessionRestore;`)(...names.map((name) => api[name]));
  const tasks = [], timers = [], notifications = [];
  const cx = {
    spawn(task) { tasks.push(task); },
    timer: { every(ms, callback) { timers.push({ ms, callback }); return { cancel() { calls.push("cancel-timer"); } }; } },
    notify() { notifications.push("notify"); }, stop_propagation() {}, sleep: async () => {},
  };
  return { api, calls, cx, driver: () => driver, driverApi: () => driverApi, sharedValues, SessionRestore: loaded, tasks, timers, notifications };
}

test("floating restore view is empty at idle and checks immediately on its 15 second schedule", async () => {
  const harness = loadPanel();
  const view = new harness.SessionRestore();
  view.init({}, harness.cx);

  const empty = view.render();
  assert.equal(empty.tag, "div");
  assert.deepEqual(empty.children, []);
  assert.equal(harness.timers[0].ms, 15_000);

  await harness.tasks.shift()(harness.cx);
  assert.deepEqual(harness.calls, ["start", "tick"]);
  const notificationsAfterStartup = harness.notifications.length;

  harness.timers[0].callback(harness.cx);
  await harness.tasks.shift()(harness.cx);
  assert.equal(harness.calls.filter((call) => call === "tick").length, 2);
  assert.equal(harness.notifications.length, notificationsAfterStartup);
});

test("periodic checks repaint when visible prompt state changes, then stay quiet when idle", async () => {
  const harness = loadPanel();
  const view = new harness.SessionRestore();
  view.init({}, harness.cx);
  await harness.tasks.shift()(harness.cx);
  const baseline = harness.notifications.length;

  harness.driver().tick = async () => {
    harness.driverApi().onChange({
      prompt: { actions: [{ key: "restore-me" }] },
      state: { spaces: [{ id: "s", folder: "/repo", tabs: [{ panes: [{ key: "restore-me" }] }] }] },
    });
    return { ready: true };
  };
  harness.timers[0].callback(harness.cx);
  await harness.tasks.shift()(harness.cx);
  assert.equal(harness.notifications.length, baseline + 1);
  assert.ok(findById(view.render(), "session-restore-bar"));

  harness.timers[0].callback(harness.cx);
  await harness.tasks.shift()(harness.cx);
  assert.equal(harness.notifications.length, baseline + 1);

  harness.driver().tick = async () => {
    harness.driverApi().onChange({ error: new Error("inventory is still unavailable") });
    return { ready: true };
  };
  harness.timers[0].callback(harness.cx);
  await harness.tasks.shift()(harness.cx);
  assert.equal(harness.notifications.length, baseline + 2);
});

test("inventory CLI uses the chat runtime node and its node fallback through the panel", async () => {
  for (const { config, expectedNode } of [
    { config: JSON.stringify({ node: "/opt/herdr/node" }), expectedNode: "/opt/herdr/node" },
    { config: null, expectedNode: "node" },
  ]) {
    const invocations = [];
    const harness = loadPanel({
      machines: () => [{ name: null, layout: "ready" }],
      spaces: () => [], panes: () => [], terminals: () => [],
      readTextFile: async (file) => file === "/app/mods/chat/config.json" ? config : null,
      hc: async () => ({ code: 0, stdout: JSON.stringify({ terminals: [], machines: [] }) }),
      exec: async (command, args) => {
        invocations.push({ command, args });
        return { code: 0, stdout: JSON.stringify({ spaces: [] }) };
      },
    });
    const view = new harness.SessionRestore();
    view.init({}, harness.cx);
    const result = await harness.driverApi().captureInventory();

    assert.equal(result.ready, true);
    assert.deepEqual(invocations.map(({ command }) => command), [expectedNode]);
    assert.deepEqual(invocations[0].args.slice(1, 2), ["layout"]);
  }
});

test("auto-restore control persists through the Herdr shared fallback", async () => {
  const harness = loadPanel({}, { forceSharedFallback: true });
  const view = new harness.SessionRestore();
  view.init({}, harness.cx);
  await harness.tasks.shift()(harness.cx);
  view.plan = { actions: [] };
  view.snapshot = { spaces: [{ id: "space", folder: "/repo", tabs: [{ panes: [{ key: "one" }] }] }] };

  const control = findById(view.render(), "session-restore-auto");
  assert.ok(control?.events.click);
  control.events.click({}, harness.cx);
  await harness.tasks.shift()(harness.cx);

  assert.equal(view.autoRestore, true);
  assert.deepEqual(harness.calls.at(-1), ["auto", true]);
  assert.equal(harness.sharedValues.get("wb-session-restore.auto"), 1);
  assert.equal(harness.driverApi().localStorage.getItem("wb-session-restore.auto"), "1");
});

test("checking mode creates no driver or timer and renders empty", () => {
  const harness = loadPanel({ checking: () => true });
  const view = new harness.SessionRestore();
  view.init({}, harness.cx);
  assert.equal(view.driver, null);
  assert.deepEqual(harness.timers, []);
  assert.deepEqual(harness.tasks, []);
  assert.deepEqual(view.render().children, []);
});

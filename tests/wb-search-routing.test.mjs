import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const titlebarSource = await readFile(new URL("../mods/wb-titlebar/main.js", import.meta.url), "utf8");
const commandsSource = await readFile(new URL("../mods/wb-commands/main.js", import.meta.url), "utf8");

function loadTitlebar(api) {
  const source = titlebarSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class Titlebar extends View", "class Titlebar extends View");
  const names = [
    "View", "div", "image", "svg", "h_flex", "theme", "window", "layout", "settings", "run",
    "openOverlay", "shared", "setShared", "exec", "checking", "nextCommand", "project", "activeSpace",
    "findNode", "SCM", "ACTIVE",
  ];
  return new Function(...names, `${source}\nreturn Titlebar;`)(...names.map((name) => api[name]));
}

function loadCommands(api) {
  const source = commandsSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class Commands extends View", "class Commands extends View");
  const names = [
    "View", "div", "svg", "v_flex", "h_flex", "InputState", "Input", "ScrollHandle", "props",
    "closeOverlay", "openOverlay", "theme", "run", "exec", "shared", "setShared", "notify", "pickFolder",
    "focused", "panes", "activeSpace", "project", "setRoot", "openInEditor", "editorCommand", "closeTab",
    "ACTIVE", "REVEAL",
  ];
  return new Function(...names, `${source}\nreturn commands;`)(...names.map((name) => api[name]));
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function titlebarHarness(commands, exec, overlayId = null) {
  const tasks = [], sharedCalls = [], runCalls = [], execCalls = [];
  const stopped = new Error("test command stream ended");
  const api = {
    View: class View {},
    div() {}, image() {}, svg() {}, h_flex() {},
    theme() {}, window: () => null, layout: () => null, settings: () => ({}),
    run: (name, args) => runCalls.push({ name, args }),
    openOverlay() {}, shared: (key) => key === "wb.search.overlay" ? overlayId : null,
    setShared: (key, value) => sharedCalls.push({ key, value }),
    exec: (command, args) => { execCalls.push({ command, args }); return exec(); },
    checking: () => false,
    nextCommand: async () => {
      const command = commands.shift();
      if (command == null) throw stopped;
      return command;
    },
    project: () => null,
    activeSpace: () => null,
    findNode: () => null,
    SCM: "scm",
    ACTIVE: "active",
  };
  const Titlebar = loadTitlebar(api);
  const view = new Titlebar();
  const cx = {
    spawn(task) { tasks.push(task); },
    timer: { after() {}, every() {} },
    notify() {},
  };
  view.init({}, cx);
  return { tasks, cx, sharedCalls, runCalls, execCalls, stopped };
}

async function dispatchTitlebarCommands(harness) {
  const loop = harness.tasks.shift();
  assert.ok(loop, "the titlebar command listener starts");
  await loop(harness.cx).catch((error) => assert.equal(error, harness.stopped));
}

test("quick Live and history commands share one popup open request", async () => {
  const status = deferred();
  const h = titlebarHarness(["search-live", "search-archive"], () => status.promise);

  await dispatchTitlebarCommands(h);

  assert.deepEqual(h.sharedCalls.map(({ value }) => value.mode), ["live", "archive"]);
  assert.equal(h.tasks.length, 1, "rapid mode changes coalesce while the open status check is pending");
  const opening = h.tasks[0](h.cx);
  assert.deepEqual(h.execCalls, [{ command: "herdr-app", args: ["status"] }]);
  status.resolve({ code: 0, stdout: JSON.stringify({ overlays: [] }), stderr: "" });
  await opening;
  assert.deepEqual(h.runCalls, [{ name: "mod.open", args: { name: "wb-search" } }]);
});

test("a titlebar search request does not toggle an already open wb-search overlay", async () => {
  const h = titlebarHarness(["search-archive"], async () => ({
    code: 0,
    stdout: JSON.stringify({ overlays: ["wb-search"] }),
    stderr: "",
  }));

  await dispatchTitlebarCommands(h);
  await h.tasks[0](h.cx);

  assert.deepEqual(h.sharedCalls.map(({ value }) => value.mode), ["archive"]);
  assert.deepEqual(h.runCalls, []);
});

test("a titlebar search request recognizes the actual shared overlay ID", async () => {
  const h = titlebarHarness(["search-archive"], async () => ({
    code: 0,
    stdout: JSON.stringify({ overlays: ["overlay-generated-42"] }),
    stderr: "",
  }), "overlay-generated-42");

  await dispatchTitlebarCommands(h);
  await h.tasks[0](h.cx);

  assert.deepEqual(h.runCalls, []);
});

test("a failed status read does not trigger the toggling mod.open command", async () => {
  const h = titlebarHarness(["search-live"], async () => ({ code: 1, stdout: "", stderr: "window unavailable" }));

  await dispatchTitlebarCommands(h);
  await h.tasks[0](h.cx);

  assert.deepEqual(h.runCalls, []);
});

test("command palette Live and history actions use the shared titlebar route", () => {
  const runCalls = [];
  const commands = loadCommands({
    View: class View {},
    div() {}, svg() {}, v_flex() {}, h_flex() {}, InputState: {}, Input: {}, ScrollHandle: {},
    props() {}, closeOverlay() {}, openOverlay() {}, theme() {},
    run: (name, args) => runCalls.push({ name, args }),
    exec() {}, shared() {}, setShared() {}, notify() {}, pickFolder() {}, focused() {}, panes() {},
    activeSpace: () => null, project: () => null, setRoot() {}, openInEditor() {}, editorCommand() {}, closeTab() {},
    ACTIVE: "active", REVEAL: "reveal",
  });
  const entries = commands().filter(([label]) => label === "Search sessions…" || label === "Search history…");
  assert.equal(entries.length, 2);

  for (const [, , action] of entries) action();

  assert.deepEqual(runCalls, [
    { name: "wb-titlebar.search-live", args: undefined },
    { name: "wb-titlebar.search-archive", args: undefined },
  ]);
});

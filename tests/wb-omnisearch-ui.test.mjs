import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";

const panelSource = await readFile(new URL("../mods/wb-omnisearch/main.js", import.meta.url), "utf8");
const stateCliPath = fileURLToPath(new URL("../mods/wb-session-restore/state-cli.mjs", import.meta.url));

function makeBuilder(events) {
  let id = null;
  let builder;
  builder = new Proxy({}, {
    get(_target, method) {
      if (method === "id") return (value) => { id = value; events.set(`${id}:rendered`, true); return builder; };
      if (method === "on_click") return (callback) => { if (id) events.set(`${id}:click`, callback); return builder; };
      if (method === "on_key_down") return (callback) => { if (id) events.set(`${id}:key`, callback); return builder; };
      if (method === "on_hover") return (callback) => { if (id) events.set(`${id}:hover`, callback); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "child") return (value) => {
        if (typeof value === "string") {
          events.texts.push(value);
          if (id) events.set(`${id}:text`, value);
        }
        return builder;
      };
      if (method === "children") return () => builder;
      return () => builder;
    },
  });
  return builder;
}

function inputState() {
  return {
    current: "",
    handlers: {},
    on(name, callback) { this.handlers[name] = callback; },
    value() { return this.current; },
    set_value(value) { this.current = value; },
    focusCalls: 0,
    focus() { this.focusCalls += 1; },
  };
}

const liveRows = [{
  addr: "host/live-1",
  space: "space-1",
  tab: "tab-live",
  spaceId: "space-1",
  tabId: "tab-live",
  pane: "live-pane",
  provider: "claude",
  sessionId: "live-session-1",
  sessionRef: "/sessions/live-session-1.jsonl",
  title: "Live conversation",
  snippet: "Live prompt",
  output: "Live transcript output",
}];

const archivedRows = [{
  provider: "claude",
  sessionId: "archive-session-1",
  sessionRef: "/sessions/archive-session-1.jsonl",
  cwd: "/repo/archive",
  title: "Archived conversation",
  snippet: "<mark>Archived</mark> prompt",
}, {
  provider: "claude",
  sessionId: "archive-session-2",
  sessionRef: "/sessions/archive-session-2.jsonl",
  cwd: "/repo/second",
  title: "Another archived conversation",
  snippet: "Second prompt",
}];

function loadPanel(api) {
  const source = panelSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class OmniSearch extends View", "class OmniSearch extends View");
  const names = ["View", "div", "svg", "h_flex", "v_flex", "InputState", "Input", "ScrollHandle",
    "appHome", "closeOverlay", "exec", "focused", "notify", "openOverlay", "panes", "props", "readTextFile", "run",
    "shared", "spaces", "theme", "checking"];
  return new Function(...names, `${source}\nreturn OmniSearch;`)(...names.map((name) => api[name]));
}

function makeHarness(overrides = {}) {
  const tasks = [], timers = [], execCalls = [], runCalls = [], closeCalls = [], openCalls = [], notifications = [], events = new Map();
  events.texts = [];
  const search = inputState();
  const focus = { pane: "focused-pane", tab: "tab-focused", space: "space-1", terminal: "host/focused", cwd: "/repo" };
  let spaces = [{ id: "space-1", active: true, folder: "/repo", tabs: [{ id: "tab-live", active: true }] }];
  let panes = [{ pane: "live-pane", tab: "tab-live", terminal: "host/live-1" }];
  let exactMatches = [];
  let exactHandler = null;
  let liveHandler = null;
  let archiveHandler = null;
  let previewHandler = null;
  const api = {
    View: class View {},
    div: () => makeBuilder(events),
    svg: () => makeBuilder(events),
    h_flex: () => makeBuilder(events),
    v_flex: () => makeBuilder(events),
    InputState: { new: () => search },
    Input: { new: () => makeBuilder(events) },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    appHome: () => "/isolated-herdr-home",
    closeOverlay: (overlay) => closeCalls.push(overlay),
    openOverlay: (overlay) => { openCalls.push(overlay); return "chat-overlay"; },
    exec: async (command, args) => {
      execCalls.push({ command, args });
      const script = args[0];
      if (script.endsWith("/omnisearch-cli.mjs")) {
        if (args[1] === "live") {
          if (args.includes("--session-id") || args.includes("--ref")) {
            if (exactHandler) return exactHandler(args);
            return { code: 0, stdout: JSON.stringify(exactMatches), stderr: "" };
          }
          if (liveHandler) return liveHandler(args);
          return { code: 0, stdout: JSON.stringify(liveRows), stderr: "" };
        }
        if (args[1] === "sessions") {
          if (archiveHandler) return archiveHandler(args);
          return { code: 0, stdout: JSON.stringify(archivedRows), stderr: "" };
        }
        if (args[1] === "preview") {
          if (previewHandler) return previewHandler(args);
          return { code: 0, stdout: JSON.stringify([{ role: "user", text: "Archive preview" }]), stderr: "" };
        }
      }
      if (script.endsWith("/state-cli.mjs") && args[1] === "command") {
        const stdout = execFileSync(process.execPath, [stateCliPath, ...args.slice(1)], { encoding: "utf8" });
        return { code: 0, stdout, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected command ${command} ${args.join(" ")}` };
    },
    focused: () => focus,
    notify: (value) => notifications.push(value),
    panes: () => panes,
    props: () => ({ overlay: "omnisearch-overlay" }),
    readTextFile: async (file) => file.endsWith("/mods/chat/config.json")
      ? JSON.stringify({ node: "/opt/quartz/node", claude: "/usr/bin/claude" })
      : file.endsWith("/data/herdr-chat/settings.json") ? JSON.stringify({}) : null,
    run: (name, args) => runCalls.push({ name, args }),
    shared: () => null,
    spaces: () => spaces,
    theme: () => ({ accent: "accent", background: "background", border: "border", chrome: "chrome", dim: "dim", foreground: "foreground", hover: "hover", muted: "muted", popover: "popover", raised: "raised", selected: "selected", ansi1: "error" }),
    checking: () => false,
    ...overrides,
  };
  const OmniSearch = loadPanel(api);
  const view = new OmniSearch();
  const cx = {
    spawn(task) { tasks.push(task); },
    timer: {
      after(ms, callback) { timers.push({ ms, callback }); },
      every(ms, callback) { timers.push({ ms, callback }); },
    },
    focus_handle: () => ({}),
    notify() {},
    stop_propagation() {},
  };
  return {
    api, view, cx, tasks, timers, execCalls, runCalls, closeCalls, openCalls, notifications, events, search,
    setSpaces(value) { spaces = value; },
    setPanes(value) { panes = value; },
    setFocus(value) { Object.assign(focus, value); },
    setExactMatches(value) { exactMatches = value; },
    setExactHandler(value) { exactHandler = value; },
    setLiveHandler(value) { liveHandler = value; },
    setArchiveHandler(value) { archiveHandler = value; },
    setPreviewHandler(value) { previewHandler = value; },
    async runNextTask() {
      const task = tasks.shift();
      assert.ok(task, "an async UI task was queued");
      await task(cx);
    },
    async runTasks() {
      while (tasks.length) await tasks.shift()(cx);
    },
    runLatestTimer(ms) {
      const timer = [...timers].reverse().find((entry) => entry.ms === ms);
      assert.ok(timer, `a ${ms} ms timer was scheduled`);
      timer.callback();
    },
  };
}

test("omnisearch opens focused and searches only the selected Live or archive mode", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  assert.ok(h.search.focusCalls > 0, "the search input takes focus when the popup opens");
  await h.runTasks();
  h.view.render();

  assert.deepEqual(h.execCalls.map(({ command }) => command), ["/opt/quartz/node"]);
  assert.deepEqual(h.execCalls.map(({ args }) => args[1]), ["live"]);
  assert.ok([...h.events.keys()].some((id) => id.startsWith("omni-live-") && id.endsWith(":click")));
  assert.ok(![...h.events.keys()].some((id) => id.startsWith("omni-archive-") && id.endsWith(":click")));

  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.view.render();
  assert.equal(h.view.query, "", "switching modes keeps the current query");
  assert.deepEqual(h.execCalls.map(({ args }) => args[1]), ["live", "sessions", "preview"]);
  assert.ok([...h.events.keys()].some((id) => id.startsWith("omni-archive-") && id.endsWith(":click")));
  assert.ok(!h.events.texts.some((text) => text.includes("<mark>")), "query highlighting is rendered as text spans, never a literal tag");
});

test("Tab switches modes when the current result list is empty", async () => {
  const h = makeHarness();
  h.setLiveHandler(async () => ({ code: 0, stdout: "[]", stderr: "" }));
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  assert.equal(h.view.mode, "live");
  assert.equal(h.view.live.length, 0);

  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  assert.equal(h.view.mode, "archive");
  assert.deepEqual(h.execCalls.map(({ args }) => args[1]), ["live", "sessions", "preview"]);
});

test("preview title renders an unmarked snippet when the selected archive has no title", async () => {
  const h = makeHarness();
  h.setArchiveHandler(async () => ({ code: 0, stdout: JSON.stringify([{
    ...archivedRows[0],
    title: "",
    snippet: "<mark>Archive</mark> headline",
  }]), stderr: "" }));
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.view.render();

  assert.equal(h.events.get("omni-preview-title:text"), "Archive headline");
  assert.ok(!h.events.texts.some((text) => text.includes("<mark>")), "the rendered title contains no literal highlight tags");
});

test("Live preview action focuses the selected session and shares duplicate protection with Enter", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();

  assert.ok(h.events.texts.includes("聚焦"), "the selected Live item exposes a compact focus action");
  h.events.get("omni-preview-action-live:click")(null, h.cx);
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);

  assert.deepEqual(h.runCalls, [
    { name: "tab.select", args: { id: "tab-live" } },
    { name: "pane.focus", args: { pane: "live-pane" } },
  ]);
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("archive title actions share the guarded Chat restore path with keyboard actions", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.view.render();

  assert.ok(h.events.texts.includes("Chat 打开"), "the selected archive exposes a Chat action");
  assert.ok(h.events.texts.includes("终端恢复"), "the selected archive exposes a terminal action");
  h.events.get("omni-preview-action-chat:click")(null, h.cx);
  h.events.get("omni-preview-action-terminal:click")(null, h.cx);
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);
  assert.equal(h.tasks.length, 1, "mouse actions and Enter share one in-flight restore");
  await h.runTasks();

  const restoreCall = h.execCalls.find(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  assert.ok(restoreCall, "the Chat button reaches the existing restore path");
  assert.equal(JSON.parse(restoreCall.args[2]).kind, "chat");
  assert.equal(h.execCalls.filter(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command").length, 1);
});

test("archive terminal action restores the selected session as a terminal", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.view.render();

  h.events.get("omni-preview-action-terminal:click")(null, h.cx);
  await h.runTasks();

  const restoreCall = h.execCalls.find(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  assert.ok(restoreCall, "the terminal button reaches the existing restore path");
  assert.equal(JSON.parse(restoreCall.args[2]).kind, "agent");
});

test("preview actions are absent and keyboard activation is inert without a selected item", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.selection = null;
  h.view.render();

  assert.ok(![...h.events.keys()].some((id) => id.startsWith("omni-preview-action-") && id.endsWith(":click")));
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);

  assert.deepEqual(h.runCalls, []);
  assert.deepEqual(h.closeCalls, []);
  assert.equal(h.tasks.length, 0);
});

test("a focused Chat pane is excluded from normal Live suggestions by its exact pane id", async () => {
  const h = makeHarness();
  h.setFocus({ pane: "current-chat-pane", tab: "chat-tab", terminal: null });
  h.setLiveHandler(async () => ({ code: 0, stdout: JSON.stringify([{
    addr: "host/current-chat",
    pane: "current-chat-pane",
    chat: "chat-current",
    provider: "claude",
    sessionId: "current-session",
    sessionRef: "/sessions/current-session.jsonl",
  }]), stderr: "" }));
  h.view.init({}, h.cx);
  await h.runTasks();

  assert.equal(h.view.live.length, 0);
  assert.equal(h.view.liveStatus, "没有活动会话");
});

test("typing keeps archive mode and debounces full history searches", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  const beforeTyping = h.execCalls.length;

  h.search.set_value("arch");
  h.search.handlers.change(null, h.cx);
  h.search.set_value("archive query");
  h.search.handlers.change(null, h.cx);
  assert.equal(h.view.mode, "archive");
  assert.equal(h.view.query, "archive query");
  assert.equal(h.execCalls.length, beforeTyping, "typing waits for the short debounce before calling the archive CLI");
  for (const timer of h.timers.filter((entry) => entry.ms === 180)) timer.callback();
  await h.runTasks();

  const newCalls = h.execCalls.slice(beforeTyping).filter(({ args }) => args[1] === "sessions");
  assert.equal(newCalls.length, 1, "rapid typing starts only one history search");
  assert.deepEqual(newCalls[0].args.slice(2, 4), ["--query", "archive query"]);
  assert.ok(!h.execCalls.slice(beforeTyping).some(({ args }) => args[1] === "live"));
});

test("restoring an archive focuses its exact already-running current session instead of starting another chat", async () => {
  const h = makeHarness();
  h.setPanes([{ pane: "focused-pane", tab: "tab-focused", terminal: "host/focused" }]);
  h.setExactMatches([{
    addr: "host/focused",
    space: "space-1",
    tab: "tab-focused",
    spaceId: "space-1",
    tabId: "tab-focused",
    provider: "claude",
    sessionId: archivedRows[0].sessionId,
    sessionRef: archivedRows[0].sessionRef,
    title: "Already running",
    snippet: "Exact match",
    output: "Current output",
  }]);
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.search.handlers.submit({ shift: false }, h.cx);
  await h.runTasks();

  const exactLookup = h.execCalls.find(({ args }) => args[0].endsWith("omnisearch-cli.mjs") && args[1] === "live" && args.includes("--provider"));
  assert.deepEqual(exactLookup.args.slice(1), [
    "live", "--provider", "claude", "--session-id", "archive-session-1", "--ref", "/sessions/archive-session-1.jsonl",
  ]);
  assert.deepEqual(h.runCalls, [], "an exact current-focus match is already open and must not start a duplicate");
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("an active Chat without a pane mapping opens its existing chat overlay instead of focusing the hidden host", async () => {
  const h = makeHarness();
  h.setSpaces([
    { id: "space-1", active: true, folder: "/repo", tabs: [{ id: "tab-live", active: true }] },
    { id: "space-2", active: false, folder: "/repo/chat", tabs: [{ id: "chat-tab", active: false }] },
  ]);
  h.setPanes([]);
  h.setLiveHandler(async () => ({ code: 0, stdout: JSON.stringify([{
    addr: "host/chat",
    spaceId: "space-2",
    tabId: "chat-tab",
    chat: "chat-existing",
    provider: "claude",
    title: "Existing Chat",
    snippet: "Current session",
    output: "Current output",
  }]), stderr: "" }));
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);

  assert.deepEqual(h.runCalls, [
    { name: "space.select", args: { id: "space-2" } },
    { name: "tab.select", args: { id: "chat-tab" } },
  ]);
  assert.deepEqual(h.openCalls, [{
    mod: "chat",
    kind: "dialog",
    width: 0.8,
    height: 0.8,
    props: { chat: "chat-existing", peek: "host/chat", provider: "claude" },
  }]);
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
  assert.ok(!h.runCalls.some(({ name }) => name === "pane.focus" || name === "terminal.peek"));
});

test("restoring an archive already open in a Chat opens that same Chat without creating another", async () => {
  const h = makeHarness();
  h.setSpaces([
    { id: "space-1", active: true, folder: "/repo", tabs: [{ id: "tab-live", active: true }] },
    { id: "space-2", active: false, folder: "/repo/archive", tabs: [{ id: "chat-tab", active: false }] },
  ]);
  h.setPanes([]);
  h.setExactMatches([{
    addr: "host/chat",
    spaceId: "space-2",
    tabId: "chat-tab",
    chat: "chat-existing",
    provider: "claude",
    sessionId: archivedRows[0].sessionId,
    sessionRef: archivedRows[0].sessionRef,
    title: "Existing Chat",
    snippet: "Current session",
    output: "Current output",
  }]);
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);
  await h.runTasks();

  assert.deepEqual(h.openCalls[0]?.props, { chat: "chat-existing", peek: "host/chat", provider: "claude" });
  assert.ok(!h.execCalls.some(({ args }) => args[0].endsWith("state-cli.mjs")), "the matched archive does not call the restore command");
  assert.ok(!h.runCalls.some(({ name }) => name === "tab.new"));
});

test("Tab previews archives and Enter restores a Chat through the shared state CLI", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();

  const previewCall = h.execCalls.find(({ args }) => args[0].endsWith("omnisearch-cli.mjs") && args[1] === "preview");
  assert.deepEqual(previewCall.args.slice(1), ["preview", "--provider", "claude", "--ref", archivedRows[0].sessionRef]);

  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);
  await h.runTasks();
  const restoreCall = h.execCalls.find(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  const pane = JSON.parse(restoreCall.args[2]);
  const options = JSON.parse(restoreCall.args[3]);
  const run = h.runCalls.find(({ name }) => name === "tab.new");

  assert.equal(pane.kind, "chat");
  assert.equal(pane.provider, "claude");
  assert.equal(pane.sessionFile, archivedRows[0].sessionRef);
  assert.equal(options.spaceId, "space-1");
  assert.equal(options.appHome, "/isolated-herdr-home");
  assert.equal(run.args.space, "space-1");
  assert.equal(run.args.mod, "chat");
  assert.equal(run.args.props.provider, "claude");
  assert.equal(run.args.props.cwd, archivedRows[0].cwd);
  assert.equal(run.args.props.session, archivedRows[0].sessionRef);
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("an exact session in another space selects that tab and focuses its pane", async () => {
  const h = makeHarness();
  h.setSpaces([
    { id: "space-1", active: true, folder: "/repo", tabs: [{ id: "tab-live", active: true }] },
    { id: "space-2", active: false, folder: "/repo/archive", tabs: [{ id: "tab-archive", active: false }] },
  ]);
  h.setPanes([{ pane: "archive-pane", tab: "tab-archive", terminal: "host/archive" }]);
  h.setExactMatches([{
    addr: "host/archive",
    space: "space-2",
    tab: "tab-archive",
    spaceId: "space-2",
    tabId: "tab-archive",
    pane: "archive-pane",
    provider: "claude",
    sessionId: archivedRows[0].sessionId,
    sessionRef: archivedRows[0].sessionRef,
    title: "Archive already running",
    snippet: "Exact match",
    output: "Current output",
  }]);
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);
  await h.runTasks();

  assert.deepEqual(h.runCalls, [
    { name: "space.select", args: { id: "space-2" } },
    { name: "tab.select", args: { id: "tab-archive" } },
    { name: "pane.focus", args: { pane: "archive-pane" } },
  ], "an existing exact session is focused across spaces instead of spawning a terminal");
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("Shift+Enter restores an archive as a terminal through the shared state CLI", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-omnisearch:key")({ key: "enter", modifiers: { shift: true } }, h.cx);
  await h.runTasks();

  const restoreCall = h.execCalls.find(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  const pane = JSON.parse(restoreCall.args[2]);
  const run = h.runCalls.find(({ name }) => name === "tab.new");
  assert.equal(pane.kind, "agent");
  assert.equal(pane.provider, "claude");
  assert.equal(pane.sessionId, archivedRows[0].sessionId);
  assert.equal(pane.sessionFile, archivedRows[0].sessionRef);
  assert.equal(run.args.space, "space-1");
  assert.ok(run.args.argv.includes("archive-session-1"));
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("Shift+Enter input submit keeps the terminal action when its key event also bubbles", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();

  h.search.handlers.submit({ shift: true }, h.cx);
  h.events.get("wb-omnisearch:key")({ key: "enter", modifiers: { shift: true } }, h.cx);
  assert.equal(h.tasks.length, 1, "both input and popup key handlers share one in-flight restore");
  await h.runTasks();

  const restoreCalls = h.execCalls.filter(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  assert.equal(restoreCalls.length, 1);
  assert.equal(JSON.parse(restoreCalls[0].args[2]).kind, "agent");
  assert.ok(h.runCalls.find(({ name }) => name === "tab.new").args.argv.includes("archive-session-1"));
});

test("a late search response cannot replace the newer live results", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  await h.runTasks();
  let finishOld;
  let markOldStarted;
  const oldStarted = new Promise((resolve) => { markOldStarted = resolve; });
  const oldLive = new Promise((resolve) => { finishOld = resolve; });
  h.setLiveHandler((args) => {
    const query = args[args.indexOf("--query") + 1];
    if (query === "older") {
      markOldStarted();
      return oldLive;
    }
    return { code: 0, stdout: JSON.stringify([{ ...liveRows[0], addr: "host/newer", title: "Newer result" }]), stderr: "" };
  });

  h.search.set_value("older");
  h.search.handlers.change(null, h.cx);
  h.runLatestTimer(180);
  const olderTask = h.tasks.shift();
  const olderWork = olderTask(h.cx);
  await oldStarted;
  h.search.set_value("newer");
  h.search.handlers.change(null, h.cx);
  h.runLatestTimer(180);
  await h.runNextTask();
  finishOld({ code: 0, stdout: JSON.stringify([{ ...liveRows[0], addr: "host/older", title: "Older result" }]), stderr: "" });
  await olderWork;

  h.view.render();
  assert.ok([...h.events.keys()].some((id) => id.includes("host-newer") && id.endsWith(":click")));
  assert.ok(![...h.events.keys()].some((id) => id.includes("host-older") && id.endsWith(":click")));
});

test("failed source queries render their error in the popup footer", async () => {
  const h = makeHarness();
  h.setArchiveHandler(async () => ({ code: 1, stdout: "", stderr: "archive store unavailable" }));
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.view.render();

  assert.match(h.view.footerError, /archive store unavailable/);
  assert.ok(h.events.has("omni-error-footer:rendered"));
});

test("selecting another successful preview does not erase an unrelated footer error", async () => {
  const h = makeHarness();
  h.setPreviewHandler(async () => ({ code: 1, stdout: "", stderr: "preview unavailable" }));
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  assert.match(h.view.footerError, /preview unavailable/);

  h.setPreviewHandler(null);
  h.view.render();
  const anotherArchive = [...h.events.entries()].find(([id]) => id.includes("archive-session-2") && id.endsWith(":click"))?.[1];
  assert.ok(anotherArchive, "another archived result is available");
  anotherArchive(null, h.cx);
  await h.runTasks();
  h.view.render();

  assert.match(h.view.footerError, /preview unavailable/);
  assert.ok(h.events.has("omni-error-footer:rendered"));
});

test("Esc invalidates an in-flight active lookup before it can launch a restored tab", async () => {
  const h = makeHarness();
  let finishLookup;
  let markLookupStarted;
  const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
  const lookup = new Promise((resolve) => { finishLookup = resolve; });
  h.setExactHandler(() => { markLookupStarted(); return lookup; });
  h.view.init({}, h.cx);
  await h.runTasks();
  h.view.render();
  h.events.get("wb-omnisearch:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-omnisearch:key")({ key: "enter" }, h.cx);
  const restoreTask = h.tasks.shift();
  const restoreWork = restoreTask(h.cx);
  await lookupStarted;
  h.events.get("wb-omnisearch:key")({ key: "escape" }, h.cx);
  finishLookup({ code: 0, stdout: "[]", stderr: "" });
  await restoreWork;

  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
  assert.ok(!h.execCalls.some(({ args }) => args[0].endsWith("state-cli.mjs")), "a closed popup does not run a restore command");
  assert.deepEqual(h.runCalls, []);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";

const panelSource = await readFile(new URL("../mods/wb-search/main.js", import.meta.url), "utf8");
const sessionsSource = await readFile(new URL("../mods/wb-search/sessions.js", import.meta.url), "utf8");
const stateCliPath = fileURLToPath(new URL("../mods/wb-session-restore/state-cli.mjs", import.meta.url));

function makeBuilder(events) {
  let id = null, highlighted = false, propSet = null;
  events.styles ??= new Map();
  let builder;
  builder = new Proxy({}, {
    get(_target, method) {
      if (method === "id") return (value) => {
        id = value;
        events.set(`${id}:rendered`, true);
        propSet = events.styles.get(id) ?? new Set();
        events.styles.set(id, propSet);
        return builder;
      };
      if (method === "on_click") return (callback) => { propSet?.add(method); if (id) events.set(`${id}:click`, callback); return builder; };
      if (method === "on_key_down") return (callback) => { propSet?.add(method); if (id) events.set(`${id}:key`, callback); return builder; };
      if (method === "on_hover") return (callback) => { propSet?.add(method); if (id) events.set(`${id}:hover`, callback); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "bg") return () => { propSet?.add(method); highlighted = true; return builder; };
      if (method === "child") return (value) => {
        propSet?.add(method);
        if (typeof value === "string") {
          events.texts.push(value);
          if (id) events.set(`${id}:text`, value);
          if (highlighted) events.highlights.push(value);
        }
        return builder;
      };
      if (method === "children") return (values = []) => { propSet?.add(method); for (const value of values) builder.child(value); return builder; };
      return () => { propSet?.add(method); return builder; };
    },
  });
  return builder;
}

function inputState(options = {}, onFocus = () => {}) {
  return {
    current: "",
    placeholder: options.placeholder ?? "",
    handlers: {},
    on(name, callback) { this.handlers[name] = callback; },
    value() { return this.current; },
    set_value(value) { this.current = String(value ?? ""); },
    focusCalls: 0,
    focus() { this.focusCalls += 1; onFocus(this); },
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

function loadSessions(api) {
  const source = sessionsSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export class SessionsController", "class SessionsController");
  const names = ["div", "svg", "h_flex", "v_flex", "ScrollHandle", "appHome", "closeOverlay", "exec",
    "focused", "openOverlay", "panes", "props", "readTextFile", "run", "spaces", "checking"];
  return new Function(...names, source + "\nreturn SessionsController;")(...names.map((name) => api[name]));
}

function loadPanel(api) {
  const source = panelSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class Search extends View", "class Search extends View");
  const names = ["View", "div", "svg", "h_flex", "v_flex", "InputState", "Input", "ScrollHandle",
    "props", "closeOverlay", "theme", "run", "shared", "setShared", "exec", "checking", "readTextFile", "writeTextFile", "notify",
    "project", "activeSpace", "openInEditor", "fileTint", "RECENT", "ACTIVE", "GOTO", "DIRTY", "FILETABS",
    "makeEntry", "search", "SessionsController"];
  return new Function(...names, source + "\nreturn Search;")(...names.map((name) => api[name]));
}

function makeHarness({ mode = "live" } = {}) {
  const tasks = [], timers = [], execCalls = [], runCalls = [], closeCalls = [], openCalls = [], notifications = [], events = new Map();
  const inputStates = [], controllers = [], sharedValues = new Map(), sharedCalls = [], editorCalls = [], writes = [];
  events.texts = [];
  events.highlights = [];
  events.styles = new Map();
  const focus = { pane: "focused-pane", tab: "tab-focused", space: "space-1", terminal: "host/focused", cwd: "/repo" };
  let spaces = [{ id: "space-1", active: true, folder: "/repo", tabs: [{ id: "tab-live", active: true }] }];
  let panes = [{ pane: "live-pane", tab: "tab-live", terminal: "host/live-1" }];
  let projectInfo = { path: "/repo", on: null };
  let propsInfo = { overlay: "omnisearch-overlay", mode };
  let exactMatches = [];
  let exactHandler = null;
  let liveHandler = null;
  let archiveHandler = null;
  let previewHandler = null;
  let rgHandler = null;
  let fileList = "src/app.js\0README.md\0src/deleted.js\0";
  let deletedList = "src/deleted.js\0";
  const fileContents = new Map([["/repo/src/app.js", "needle in app\nneedle twice\n"], ["/repo/README.md", "needle in readme\n"]]);
  let focusedInput = null;
  const api = {
    View: class View {},
    div: () => makeBuilder(events),
    svg: () => makeBuilder(events),
    h_flex: () => makeBuilder(events),
    v_flex: () => makeBuilder(events),
    InputState: { new: (options = {}) => {
      const state = inputState(options, (next) => { focusedInput = next; });
      inputStates.push(state);
      return state;
    } },
    Input: { new: () => makeBuilder(events) },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    appHome: () => "/isolated-herdr-home",
    closeOverlay: (overlay) => closeCalls.push(overlay),
    openOverlay: (overlay) => { openCalls.push(overlay); return "chat-overlay"; },
    exec: async (command, args, options = {}) => {
      execCalls.push({ command, args, options });
      const script = args[0] ?? "";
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
      if (command === "git" && args[0] === "rev-parse") return { code: 0, stdout: "", stderr: "" };
      if (command === "git" && args[0] === "ls-files") {
        return { code: 0, stdout: args.includes("--deleted") ? deletedList : fileList, stderr: "" };
      }
      if (command === "rg" && args.includes("--files")) return { code: 0, stdout: fileList, stderr: "" };
      if (command === "rg" && args.includes("--line-number")) {
        if (rgHandler) return rgHandler(args, options);
        return { code: 0, stdout: "./src/app.js\0" + "1:1:needle in app\n" + "./README.md\0" + "2:3:needle in readme\n", stderr: "" };
      }
      if (command === "git" && args.includes("-n")) return { code: 0, stdout: "src/app.js:1:1:needle in app\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected command " + command + " " + args.join(" ") };
    },
    focused: () => focus,
    notify: (value) => notifications.push(value),
    panes: () => panes,
    props: () => propsInfo,
    readTextFile: async (file) => {
      if (file.endsWith("/mods/chat/config.json")) return JSON.stringify({ node: "/opt/quartz/node", claude: "/usr/bin/claude" });
      if (file.endsWith("/data/herdr-chat/settings.json")) return JSON.stringify({});
      return fileContents.get(file) ?? "";
    },
    writeTextFile: async (file, value, expected) => {
      writes.push({ file, value, expected });
      fileContents.set(file, value);
    },
    run: (name, args) => runCalls.push({ name, args }),
    shared: (key) => sharedValues.get(key) ?? null,
    setShared: (key, value) => { sharedValues.set(key, value); sharedCalls.push({ key, value }); },
    spaces: () => spaces,
    project: () => projectInfo,
    activeSpace: () => spaces.find((space) => space.active) ?? null,
    openInEditor: (value) => editorCalls.push(value),
    fileTint: () => "file",
    RECENT: "ide.recent",
    ACTIVE: "ide.active",
    GOTO: "ide.goto",
    DIRTY: "ide.dirty",
    FILETABS: "ide.filetabs",
    makeEntry: (file) => ({ path: file, name: file.slice(file.lastIndexOf("/") + 1), lowerPath: file.toLowerCase(), lowerName: file.slice(file.lastIndexOf("/") + 1).toLowerCase() }),
    search: (query, entries, limit) => entries.filter((entry) => entry.path.toLowerCase().includes(query.toLowerCase())).slice(0, limit),
    theme: () => ({ accent: "accent", background: "background", border: "border", chrome: "chrome", dim: "dim",
      foreground: "foreground", hover: "hover", input: "input", muted: "muted", popover: "popover",
      raised: "raised", selected: "selected", blocked: "mark", ansi1: "error" }),
    checking: () => false,
  };
  const BaseSessionsController = loadSessions(api);
  api.SessionsController = class CapturedSessionsController extends BaseSessionsController {
    constructor() { super(); this.methodCalls = []; controllers.push(this); }
    enter(query, cx, mode) { this.methodCalls.push({ method: "enter", query, mode }); return super.enter(query, cx, mode); }
    update(query, cx, mode) { this.methodCalls.push({ method: "update", query, mode }); return super.update(query, cx, mode); }
    leave(...args) { this.methodCalls.push({ method: "leave" }); return super.leave(...args); }
    move(delta, cx) { this.methodCalls.push({ method: "move", delta }); return super.move(delta, cx); }
    activate(cx, terminal) { this.methodCalls.push({ method: "activate", terminal: Boolean(terminal) }); return super.activate(cx, terminal); }
  };
  const Search = loadPanel(api);
  const view = new Search();
  const cx = {
    stopPropagationCalls: 0,
    spawn(task) { tasks.push(task); },
    timer: {
      after(ms, callback) { timers.push({ kind: "after", ms, callback }); },
      every(ms, callback) { timers.push({ kind: "every", ms, callback }); },
    },
    focus_handle: () => ({ focus() {} }),
    notify() {},
    stop_propagation() { this.stopPropagationCalls++; },
  };
  return {
    api, view, cx, tasks, timers, execCalls, runCalls, closeCalls, openCalls, notifications, events, sharedCalls, editorCalls, writes, inputStates,
    get sessions() { return controllers[0]; },
    get sessionCalls() { return execCalls.filter(({ args }) => args[0]?.endsWith("/omnisearch-cli.mjs")); },
    get search() { return view.input ?? inputStates[0]; },
    get include() { return view.include ?? inputStates[1]; },
    get replace() { return view.replaceInput ?? inputStates[2]; },
    get focusedInput() { return focusedInput; },
    setSpaces(value) { spaces = value; },
    setPanes(value) { panes = value; },
    setFocus(value) { Object.assign(focus, value); },
    setProject(value) { projectInfo = value; },
    setProps(value) { propsInfo = { ...propsInfo, ...value }; },
    setShared(key, value) { api.setShared(key, value); },
    setFileList(value) { fileList = value; },
    setDeletedList(value) { deletedList = value; },
    setExactMatches(value) { exactMatches = value; },
    setExactHandler(value) { exactHandler = value; },
    setLiveHandler(value) { liveHandler = value; },
    setArchiveHandler(value) { archiveHandler = value; },
    setPreviewHandler(value) { previewHandler = value; },
    setRgHandler(value) { rgHandler = value; },
    init() { view.init({}, cx); },
    render() { events.clear(); events.texts = []; events.highlights = []; events.styles.clear(); view.render(cx); },
    type(state, value) { state.set_value(value); state.handlers.change?.({}, cx); },
    click(id) { this.render(); const callback = events.get(id + ":click"); assert.ok(callback, "rendered click handler: " + id); callback({}, cx); },
    key(event, id = "wb-search") { this.render(); const callback = events.get(id + ":key"); assert.ok(callback, "rendered key handler: " + id); callback(event, cx); },
    async runNextTask() {
      const task = tasks.shift();
      assert.ok(task, "an async UI task was queued");
      await task(cx);
    },
    async runTasks() { while (tasks.length) await tasks.shift()(cx); },
    runLatestTimer(ms, kind = "after") {
      const timer = [...timers].reverse().find((entry) => entry.ms === ms && entry.kind === kind);
      assert.ok(timer, "a " + ms + " ms " + kind + " timer was scheduled");
      timer.callback(cx);
    },
  };
}

test("each mode tab selects its mode and refreshes the search placeholder", async () => {
  const h = makeHarness({ mode: "files" });
  const placeholders = {
    files: "搜索文件… name:42 定位行，:42 跳到当前文件",
    content: "搜索文件内容…",
    live: "搜索活动会话…",
    archive: "搜索历史会话…",
  };
  h.init();
  await h.runTasks();

  for (const mode of ["files", "content", "live", "archive"]) {
    h.click(`wb-search-mode-${mode}`);
    await h.runTasks();
    assert.equal(h.view.mode, mode);
    assert.equal(h.search.placeholder, placeholders[mode]);
  }
});

test("Tab and Shift+Tab cycle through all four search modes", async () => {
  const h = makeHarness({ mode: "files" });
  h.init();
  await h.runTasks();

  for (const [key, shift, mode] of [["Tab", false, "content"], ["tab", false, "live"], ["Tab", false, "archive"], ["tab", false, "files"],
    ["Tab", true, "archive"], ["Tab", true, "live"], ["Tab", true, "content"], ["Tab", true, "files"]]) {
    h.key({ key, modifiers: { shift } });
    await h.runTasks();
    assert.equal(h.view.mode, mode);
  }
});

test("wb.search.request routes each mode with its query", async () => {
  const h = makeHarness({ mode: "files" });
  h.init();
  await h.runTasks();

  for (const [at, mode] of ["files", "content", "live", "archive"].entries()) {
    const query = `route-${mode}`;
    h.setShared("wb.search.request", { at: at + 1, mode, query });
    h.runLatestTimer(200, "every");
    await h.runTasks();
    assert.equal(h.view.mode, mode);
    assert.equal(h.view.query, query);
    assert.equal(h.search.value(), query);
  }

  assert.ok(h.execCalls.some(({ command, args }) => command === "rg" && args.includes("--line-number") && args.at(-2) === "route-content"));
  assert.ok(h.execCalls.some(({ args }) => args[0]?.endsWith("/omnisearch-cli.mjs") && args[1] === "live" && args.includes("route-live")));
  assert.ok(h.execCalls.some(({ args }) => args[0]?.endsWith("/omnisearch-cli.mjs") && args[1] === "sessions" && args.includes("route-archive")));
});

test("Tab in include and replace fields does not switch search mode", async () => {
  const h = makeHarness({ mode: "content" });
  h.init();
  await h.runTasks();

  h.key({ key: "Tab" }, "wb-include");
  assert.equal(h.view.mode, "content");
  h.key({ key: "Tab", modifiers: { shift: true } }, "wb-replace");
  assert.equal(h.view.mode, "content");
  assert.equal(h.cx.stopPropagationCalls, 2);
});

test("folder and space changes preserve an in-flight global search and files rereads the new project", async () => {
  const h = makeHarness({ mode: "live" });
  h.init();
  await h.runTasks();

  let finishSearch, markSearchStarted;
  const searchStarted = new Promise((resolve) => { markSearchStarted = resolve; });
  const pendingSearch = new Promise((resolve) => { finishSearch = resolve; });
  h.setLiveHandler((args) => {
    if (args.includes("global-query")) {
      markSearchStarted();
      return pendingSearch;
    }
    return { code: 0, stdout: "[]", stderr: "" };
  });
  h.type(h.search, "global-query");
  h.runLatestTimer(180);
  const task = h.tasks.shift();
  assert.ok(task, "the debounced global search starts");
  const searchWork = task(h.cx);
  await searchStarted;
  const token = h.sessions.searchToken;

  h.setSpaces([
    { id: "space-1", active: false, folder: "/repo", tabs: [{ id: "tab-live", active: true }] },
    { id: "space-2", active: true, folder: "/new/project", tabs: [{ id: "tab-new", active: true }] },
  ]);
  h.setProject({ path: "/new/project", on: "remote-origin" });
  h.setFileList("src/new-project.js\0");
  h.runLatestTimer(200, "every");
  assert.equal(h.sessions.searchToken, token, "a project switch does not invalidate the global session query");

  finishSearch({ code: 0, stdout: JSON.stringify([{ ...liveRows[0], addr: "host/global", title: "Global match" }]), stderr: "" });
  await searchWork;
  assert.equal(h.sessions.live[0]?.addr, "host/global");

  h.click("wb-search-mode-files");
  await h.runTasks();
  const listing = h.execCalls.find(({ command, args }) => command === "git" && args[0] === "ls-files");
  assert.equal(listing?.options.cwd, "/new/project");
  assert.equal(listing?.options.on, "remote-origin");
  assert.deepEqual(h.view.entries.map((entry) => entry.path), ["src/new-project.js"]);
});

test("unified search opens focused and searches only the selected Live or archive mode", async () => {
  const h = makeHarness();
  h.init();
  assert.ok(h.search.focusCalls > 0, "the search input takes focus when the popup opens");
  await h.runTasks();
  h.render();

  assert.deepEqual(h.execCalls.map(({ command }) => command), ["/opt/quartz/node"]);
  assert.deepEqual(h.execCalls.map(({ args }) => args[1]), ["live"]);
  assert.ok([...h.events.keys()].some((id) => id.startsWith("wb-search-live-") && id.endsWith(":click")));
  assert.ok(![...h.events.keys()].some((id) => id.startsWith("wb-search-archive-") && id.endsWith(":click")));

  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.render();
  assert.equal(h.view.query, "", "switching modes keeps the current query");
  assert.deepEqual(h.execCalls.map(({ args }) => args[1]), ["live", "sessions", "preview"]);
  assert.ok([...h.events.keys()].some((id) => id.startsWith("wb-search-archive-") && id.endsWith(":click")));
  assert.ok(!h.events.texts.some((text) => text.includes("<mark>")), "query highlighting is rendered as text spans, never a literal tag");
});

test("Tab switches modes when the current result list is empty", async () => {
  const h = makeHarness();
  h.setLiveHandler(async () => ({ code: 0, stdout: "[]", stderr: "" }));
  h.init();
  await h.runTasks();
  h.render();
  assert.equal(h.view.mode, "live");
  assert.equal(h.sessions.live.length, 0);

  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.render();

  assert.equal(h.events.get("wb-search-preview-title:text"), "Archive headline");
  assert.ok(!h.events.texts.some((text) => text.includes("<mark>")), "the rendered title contains no literal highlight tags");
});

test("Live preview action focuses the selected session and shares duplicate protection with Enter", async () => {
  const h = makeHarness();
  h.init();
  await h.runTasks();
  h.render();

  assert.ok(h.events.texts.includes("聚焦"), "the selected Live item exposes a compact focus action");
  h.events.get("wb-search-preview-action-live:click")(null, h.cx);
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);

  assert.deepEqual(h.runCalls, [
    { name: "tab.select", args: { id: "tab-live" } },
    { name: "pane.focus", args: { pane: "live-pane" } },
  ]);
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("archive title actions share the guarded Chat restore path with keyboard actions", async () => {
  const h = makeHarness();
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.render();

  assert.ok(h.events.texts.includes("Chat 打开"), "the selected archive exposes a Chat action");
  assert.ok(h.events.texts.includes("终端恢复"), "the selected archive exposes a terminal action");
  h.events.get("wb-search-preview-action-chat:click")(null, h.cx);
  h.events.get("wb-search-preview-action-terminal:click")(null, h.cx);
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);
  assert.equal(h.tasks.length, 1, "mouse actions and Enter share one in-flight restore");
  await h.runTasks();

  const restoreCall = h.execCalls.find(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  assert.ok(restoreCall, "the Chat button reaches the existing restore path");
  assert.equal(JSON.parse(restoreCall.args[2]).kind, "chat");
  assert.equal(h.execCalls.filter(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command").length, 1);
});

test("archive terminal action restores the selected session as a terminal", async () => {
  const h = makeHarness();
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.render();

  h.events.get("wb-search-preview-action-terminal:click")(null, h.cx);
  await h.runTasks();

  const restoreCall = h.execCalls.find(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  assert.ok(restoreCall, "the terminal button reaches the existing restore path");
  assert.equal(JSON.parse(restoreCall.args[2]).kind, "agent");
});

test("preview actions are absent and keyboard activation is inert without a selected item", async () => {
  const h = makeHarness();
  h.init();
  await h.runTasks();
  h.sessions.selection = null;
  h.render();

  assert.ok(![...h.events.keys()].some((id) => id.startsWith("wb-search-preview-action-") && id.endsWith(":click")));
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);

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
  h.init();
  await h.runTasks();

  assert.equal(h.sessions.live.length, 0);
  assert.equal(h.sessions.liveStatus, "没有活动会话");
});

test("typing keeps archive mode and debounces full history searches", async () => {
  const h = makeHarness();
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);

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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);
  await h.runTasks();

  assert.deepEqual(h.openCalls[0]?.props, { chat: "chat-existing", peek: "host/chat", provider: "claude" });
  assert.ok(!h.execCalls.some(({ args }) => args[0].endsWith("state-cli.mjs")), "the matched archive does not call the restore command");
  assert.ok(!h.runCalls.some(({ name }) => name === "tab.new"));
});

test("Tab previews archives and Enter restores a Chat through the shared state CLI", async () => {
  const h = makeHarness();
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();

  const previewCall = h.execCalls.find(({ args }) => args[0].endsWith("omnisearch-cli.mjs") && args[1] === "preview");
  assert.deepEqual(previewCall.args.slice(1), ["preview", "--provider", "claude", "--ref", archivedRows[0].sessionRef]);

  h.events.get("wb-search:key")({ key: "enter" }, h.cx);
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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);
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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-search:key")({ key: "enter", modifiers: { shift: true } }, h.cx);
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
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();

  h.search.handlers.submit({ shift: true }, h.cx);
  h.events.get("wb-search:key")({ key: "enter", modifiers: { shift: true } }, h.cx);
  assert.equal(h.tasks.length, 1, "both input and popup key handlers share one in-flight restore");
  await h.runTasks();

  const restoreCalls = h.execCalls.filter(({ args }) => args[0].endsWith("state-cli.mjs") && args[1] === "command");
  assert.equal(restoreCalls.length, 1);
  assert.equal(JSON.parse(restoreCalls[0].args[2]).kind, "agent");
  assert.ok(h.runCalls.find(({ name }) => name === "tab.new").args.argv.includes("archive-session-1"));
});

test("a late search response cannot replace the newer live results", async () => {
  const h = makeHarness();
  h.init();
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

  h.render();
  assert.ok([...h.events.keys()].some((id) => id.includes("host-newer") && id.endsWith(":click")));
  assert.ok(![...h.events.keys()].some((id) => id.includes("host-older") && id.endsWith(":click")));
});

test("failed source queries render their error in the popup footer", async () => {
  const h = makeHarness();
  h.setArchiveHandler(async () => ({ code: 1, stdout: "", stderr: "archive store unavailable" }));
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.render();

  assert.match(h.sessions.footerError, /archive store unavailable/);
  assert.ok(h.events.has("wb-search-session-error:rendered"));
});

test("selecting another successful preview does not erase an unrelated footer error", async () => {
  const h = makeHarness();
  h.setPreviewHandler(async () => ({ code: 1, stdout: "", stderr: "preview unavailable" }));
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  assert.match(h.sessions.footerError, /preview unavailable/);

  h.setPreviewHandler(null);
  h.render();
  const anotherArchive = [...h.events.entries()].find(([id]) => id.includes("archive-session-2") && id.endsWith(":click"))?.[1];
  assert.ok(anotherArchive, "another archived result is available");
  anotherArchive(null, h.cx);
  await h.runTasks();
  h.render();

  assert.match(h.sessions.footerError, /preview unavailable/);
  assert.ok(h.events.has("wb-search-session-error:rendered"));
});

test("Esc invalidates an in-flight active lookup before it can launch a restored tab", async () => {
  const h = makeHarness();
  let finishLookup;
  let markLookupStarted;
  const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
  const lookup = new Promise((resolve) => { finishLookup = resolve; });
  h.setExactHandler(() => { markLookupStarted(); return lookup; });
  h.init();
  await h.runTasks();
  h.render();
  h.events.get("wb-search:key")({ key: "tab" }, h.cx);
  await h.runTasks();
  h.events.get("wb-search:key")({ key: "enter" }, h.cx);
  const restoreTask = h.tasks.shift();
  const restoreWork = restoreTask(h.cx);
  await lookupStarted;
  h.events.get("wb-search:key")({ key: "escape" }, h.cx);
  finishLookup({ code: 0, stdout: "[]", stderr: "" });
  await restoreWork;

  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
  assert.ok(!h.execCalls.some(({ args }) => args[0].endsWith("state-cli.mjs")), "a closed popup does not run a restore command");
  assert.deepEqual(h.runCalls, []);
});

test("Files mode lists project files, excludes deleted entries, and shows only this space's recent files", async () => {
  const h = makeHarness({ mode: "files" });
  h.setShared("ide.recent", { "space-1": [
    { path: "/repo/src/app.js" },
    { path: "/outside/private.js" },
  ] });
  h.init();
  await h.runTasks();
  h.render();

  assert.deepEqual(h.view.entries.map((entry) => entry.path), ["README.md", "src/app.js"]);
  assert.deepEqual(h.view.results.map((entry) => entry.path), ["src/app.js"]);
  assert.ok(h.execCalls.some(({ command, args }) => command === "git" && args[0] === "ls-files" && args.includes("--exclude-standard")));
  assert.ok(h.execCalls.some(({ command, args }) => command === "git" && args[0] === "ls-files" && args.includes("--deleted")));
  assert.ok(![...h.events.keys()].some((id) => id.includes("private.js") || id.includes("deleted.js")));

  h.click("wb-f-src/app.js");
  assert.deepEqual(h.editorCalls, [{ path: "/repo/src/app.js", on: null, rel: "src/app.js" }]);
  assert.deepEqual(h.closeCalls, ["omnisearch-overlay"]);
});

test("Files mode opens name:line:column results and sends :line:column to the active editor", async () => {
  const named = makeHarness({ mode: "files" });
  named.init();
  await named.runTasks();
  named.type(named.search, "app.js:42:7");
  named.search.handlers.submit({}, named.cx);

  assert.deepEqual(named.editorCalls, [{ path: "/repo/src/app.js", on: null, rel: "src/app.js", line: 42, column: 7 }]);

  const active = makeHarness({ mode: "files" });
  active.setShared("ide.active", { "space-1": { uid: "editor-1" } });
  active.init();
  await active.runTasks();
  active.type(active.search, ":42:7");
  active.search.handlers.submit({}, active.cx);

  const jump = active.sharedCalls.filter(({ key }) => key === "ide.goto").at(-1);
  assert.equal(jump.value.uid, "editor-1");
  assert.equal(jump.value.line, 42);
  assert.equal(jump.value.column, 7);
  assert.ok(jump.value.at, "the editor jump request has a fresh id");
  assert.deepEqual(active.closeCalls, ["omnisearch-overlay"]);
});

test("Content mode calls ripgrep with its flags and include glob, highlights hits, and navigates only visible rows", async () => {
  const h = makeHarness({ mode: "content" });
  h.init();
  h.type(h.search, "needle");
  h.include.set_value("src/**");
  h.click("wb-case");
  h.click("wb-word");
  h.click("wb-re");
  await h.runTasks();

  const rg = h.execCalls.filter(({ command, args }) => command === "rg" && args.includes("--line-number")).at(-1);
  assert.deepEqual(rg.options, { cwd: "/repo", on: null, timeout: 20000 });
  assert.ok(rg.args.includes("--case-sensitive"));
  assert.ok(rg.args.includes("--word-regexp"));
  assert.ok(!rg.args.includes("--fixed-strings"), "regex mode omits the fixed-string flag");
  const includeIndex = rg.args.lastIndexOf("-g");
  assert.deepEqual(rg.args.slice(includeIndex, includeIndex + 2), ["-g", "src/**"]);
  assert.deepEqual(rg.args.slice(-3), ["--", "needle", "."]);
  assert.equal(h.view.groups.length, 2);

  h.render();
  assert.ok(h.events.highlights.includes("needle"), "the matching substring is rendered as a highlight span");
  h.click("wb-g-src/app.js");
  assert.equal(h.view.at, 1, "collapsing the selected group moves selection to the next visible match");
  assert.equal(h.view.selected().file, "README.md");
  h.key({ key: "up" });
  assert.equal(h.view.selected().file, "README.md", "arrow navigation does not select a hidden row");
  h.search.handlers.submit({}, h.cx);
  assert.deepEqual(h.editorCalls, [{ path: "/repo/README.md", on: null, rel: "README.md", line: 2, column: 3 }]);
});

test("Content replace confirms before writing and replaces matches in the listed files", async () => {
  const h = makeHarness({ mode: "content" });
  h.init();
  h.type(h.search, "needle");
  h.search.handlers.submit({}, h.cx);
  await h.runTasks();
  h.replace.set_value("matched");

  h.click("wb-replace-all");
  assert.equal(h.writes.length, 0, "the first click only asks for confirmation");
  h.render();
  assert.ok(h.events.texts.includes("确认替换 2 个文件"));
  h.click("wb-replace-all");
  await h.runTasks();

  assert.deepEqual(h.writes.map(({ file, value }) => ({ file, value })), [
    { file: "/repo/src/app.js", value: "matched in app\nmatched twice\n" },
    { file: "/repo/README.md", value: "matched in readme\n" },
  ]);
});

test("session containers enforce vertical overflow and stretch constraints", async () => {
  const h = makeHarness({ mode: "live" });
  h.init();
  await h.runTasks();
  h.render();

  for (const [id, required] of [
    ["wb-search", ["overflow_hidden", "min_h", "min_w"]],
    ["wb-search-sessions", ["overflow_hidden", "flex_1", "min_h"]],
    ["wb-search-session-work-area", ["items_stretch", "overflow_hidden", "flex_1", "min_h"]],
    ["wb-search-session-results-column", ["h_full", "overflow_hidden", "min_h", "flex_none"]],
    ["wb-search-session-preview", ["h_full", "overflow_hidden", "flex_1", "min_h"]],
  ]) {
    const props = h.events.styles.get(id);
    assert.ok(props, `element ${id} rendered`);
    for (const prop of required) assert.ok(props.has(prop), `${id} must set ${prop}`);
  }
});

test("archive rows without a query show clean metadata instead of repeating the title", async () => {
  const h = makeHarness({ mode: "archive" });
  h.setArchiveHandler(async () => ({
    code: 0,
    stdout: JSON.stringify([{
      provider: "claude",
      sessionId: "arch-meta-1",
      sessionRef: "/sessions/arch-meta-1.jsonl",
      cwd: "/repo/archive",
      title: "Fix database lock",
      snippet: "Fix database lock",
      updatedAt: Date.now() - 120_000,
    }]),
    stderr: "",
  }));
  h.init();
  await h.runTasks();
  h.render();

  const titleMatches = h.events.texts.filter((text) => text === "Fix database lock");
  assert.equal(titleMatches.length, 2, "title appears once in the left row and once in the preview header, never duplicated in line 2");
  assert.ok(h.events.texts.some((text) => /^Claude · repo\/archive · \d+ 分钟前$/.test(text)));
});

test("live Chat sessions load structured conversation turns with clean fallback when preview fails", async () => {
  const h = makeHarness({ mode: "live" });
  h.setLiveHandler(async () => ({
    code: 0,
    stdout: JSON.stringify([{
      addr: "host/chat-live",
      space: "Workspace",
      tab: "Review",
      provider: "claude",
      chat: "chat-live",
      isChat: true,
      sessionId: "live-chat-1",
      sessionRef: "/sessions/live-chat.jsonl",
      title: "Review",
      snippet: "Working on tests",
      output: "\u001b[31mherdr-chat-host 0.7.0\nWorking on tests",
    }]),
    stderr: "",
  }));
  h.setPreviewHandler(async () => ({
    code: 0,
    stdout: JSON.stringify([
      { role: "user", text: "Please check tests" },
      { role: "assistant", text: "All green" },
    ]),
    stderr: "",
  }));
  h.init();
  await h.runTasks();
  h.render();

  assert.ok(h.execCalls.some(({ args }) => args[1] === "preview" && args.includes("/sessions/live-chat.jsonl")));
  assert.ok(h.events.texts.includes("Please check tests"));
  assert.ok(h.events.texts.includes("All green"));
  assert.equal(h.sessions.footerError, null);

  // When preview fails for another live Chat item, keep cleaned fallback output without setting footerError
  h.setPreviewHandler(async () => ({ code: 1, stdout: "", stderr: "unreadable transcript" }));
  h.sessions.select("live", {
    addr: "host/chat-fallback",
    space: "Workspace",
    tab: "Fallback",
    provider: "claude",
    chat: "chat-fallback",
    isChat: true,
    sessionId: "live-chat-2",
    sessionRef: "/sessions/missing.jsonl",
    title: "Fallback",
    output: "herdr-chat-host banner\n\u001b[32mclean fallback line\u001b[0m",
  }, h.cx);
  await h.runTasks();
  h.render();

  assert.equal(h.sessions.footerError, null);
  assert.ok(h.events.texts.includes("clean fallback line"));
  assert.ok(!h.events.texts.some((text) => text.includes("herdr-chat-host") || text.includes("\u001b")));
});

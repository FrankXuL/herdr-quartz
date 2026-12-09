import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";

const panelSource = await readFile(new URL("../mods/wb-history/main.js", import.meta.url), "utf8");
const stateCliPath = fileURLToPath(new URL("../mods/wb-session-restore/state-cli.mjs", import.meta.url));

function makeBuilder(events) {
  let id = null;
  let builder;
  builder = new Proxy({}, {
    get(_target, method) {
      if (method === "id") return (value) => { id = value; return builder; };
      if (method === "on_click") return (callback) => { if (id) events.set(id, callback); return builder; };
      if (method === "on_hover") return (callback) => { if (id) events.set(`${id}:hover`, callback); return builder; };
      if (method === "truncate" || method === "whitespace_normal") return () => { if (id) events.set(`${id}:${method}`, true); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "child" || method === "children") return () => builder;
      return () => builder;
    },
  });
  return builder;
}

function loadPanel(api) {
  const source = panelSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class History extends View", "class History extends View");
  const names = ["View", "div", "image", "svg", "h_flex", "v_flex", "InputState", "Input", "ScrollHandle",
    "appHome", "exec", "nextCommand", "notify", "readTextFile", "run", "shared", "spaces", "theme", "checking"];
  return new Function(...names, `${source}\nreturn { History, relativeTime, previewText, providerIcon };`)(...names.map((name) => api[name]));
}

function inputState() {
  return {
    current: "",
    handlers: {},
    on(name, callback) { this.handlers[name] = callback; },
    value() { return this.current; },
    set_value(value) { this.current = value; },
    focusCalls: 0,
    focus() { this.focusCalls++; },
  };
}

function fixtureSessions() {
  const first = {
    id: "claude-session-quoted",
    provider: "claude",
    cwd: "/repo-root",
    title: "Needle session",
    firstMessage: "Needle prompt",
    updatedAt: 1760000000000,
    messageCount: 4,
    sessionRef: "/sessions/with ' quote $HOME.jsonl",
  };
  const older = Array.from({ length: 204 }, (_, index) => ({
    id: `claude-${index + 1}`,
    provider: "claude",
    cwd: "/repo-root",
    title: `Older session ${index + 1}`,
    firstMessage: `Prompt ${index + 1}`,
    updatedAt: 1750000000000 - index,
    messageCount: 2,
    sessionRef: `/sessions/claude-${index + 1}.jsonl`,
  }));
  const switchedSpace = {
    id: "codex-explicit-thread-id",
    provider: "codex",
    cwd: "/fallback-root",
    title: "Space two session",
    firstMessage: "A different space",
    updatedAt: 1760000000001,
    messageCount: 2,
    sessionRef: "/codex/rollout-01234567-89ab-cdef-0123-456789abcdef.jsonl",
  };
  return { first, sessions: [first, ...older, switchedSpace], switchedSpace };
}

function makeHarness() {
  const { first, sessions, switchedSpace } = fixtureSessions();
  let spaces = [{ id: "space-1", active: true, folder: "/space-folder" }];
  let roots = { "space-1": { path: "/repo-root" } };
  const tasks = [], timers = [], execCalls = [], runCalls = [], notifications = [], events = new Map();
  const search = inputState();
  const cx = {
    spawn(task) { tasks.push(task); },
    timer: { every(ms, fn) { timers.push({ ms, fn }); } },
    notify() {},
    stopPropagationCalls: 0,
    stop_propagation() { this.stopPropagationCalls++; },
  };
  const ui = () => makeBuilder(events);
  const api = {
    View: class View {},
    div: ui,
    image: ui,
    svg: ui,
    h_flex: ui,
    v_flex: ui,
    InputState: { new: () => search },
    Input: { new: () => ui() },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    appHome: () => "/isolated-herdr-home",
    nextCommand: () => new Promise(() => {}),
    notify: (value) => notifications.push(value),
    readTextFile: async (path) => path.endsWith("/mods/chat/config.json")
      ? JSON.stringify({ node: "node-stub", claude: "/usr/bin/claude", codex: "/usr/bin/codex", agy: "/usr/bin/agy" })
      : path.endsWith("/data/herdr-chat/settings.json")
        ? JSON.stringify({ claude: { tui: ["/custom/claude"], command: "/usr/bin/claude" }, codex: { args: ["--profile", "work"] } })
        : null,
    run: (name, args) => runCalls.push({ name, args }),
    shared: (key) => key === "ide.roots" ? roots : null,
    spaces: () => spaces,
    theme: () => ({ background: "#fff", foreground: "#111", border: "#ddd", muted: "#777", accent: "#55f", selected: "#eee", hover: "#ddd", raised: "#fafafa", dim: "#888", ansi1: "#f00" }),
    checking: () => false,
    exec: async (command, args) => {
      execCalls.push({ command, args });
      const script = args[0];
      if (script.endsWith("/wb-history/history-cli.mjs") && args[1] === "list") {
        const option = (name) => args[args.indexOf(name) + 1];
        const cwd = option("--cwd"), provider = option("--provider"), limit = Number(option("--limit"));
        return { code: 0, stdout: JSON.stringify(sessions.filter((item) => item.cwd === cwd && (provider === "all" || item.provider === provider)).slice(0, limit)), stderr: "" };
      }
      if (script.endsWith("/wb-history/history-cli.mjs") && args[1] === "preview") {
        const ref = args[args.indexOf("--ref") + 1];
        return { code: 0, stdout: JSON.stringify({ provider: "claude", ref, turns: [{ role: "user", text: "Needle preview" }] }), stderr: "" };
      }
      if (script.endsWith("/wb-session-restore/state-cli.mjs") && args[1] === "command") {
        const stdout = execFileSync(process.execPath, [stateCliPath, ...args.slice(1)], { encoding: "utf8" });
        return { code: 0, stdout, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected command ${command} ${args.join(" ")}` };
    },
  };
  const { History, relativeTime, previewText } = loadPanel(api);
  const view = new History();
  return {
    view, cx, tasks, timers, execCalls, runCalls, notifications, events, relativeTime, previewText,
    first, switchedSpace,
    setSpaces(value) { spaces = value; },
    setRoots(value) { roots = value; },
    async runNextTask() { const task = tasks.shift(); assert.ok(task, "an async task was queued"); await task(cx); },
  };
}

test("history timestamps stay compact and transcript text preserves line breaks up to 800 characters", () => {
  const h = makeHarness();
  const now = new Date(2026, 5, 10, 12, 0).getTime();
  assert.equal(h.relativeTime(now - 5 * 60_000, now), "5m 前");
  assert.equal(h.relativeTime(new Date(2026, 5, 9, 15, 0).getTime(), now), "昨天");
  assert.equal(h.relativeTime(new Date(2026, 4, 3, 7, 8).getTime(), now), "05/03 07:08");
  assert.equal(h.previewText("first\r\nsecond"), "first\nsecond");
  assert.equal(h.previewText("x".repeat(801)).length, 800);
});

async function waitFor(predicate, detail = "") {
  for (let i = 0; i < 20 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(predicate(), `the async restore action completed${detail ? `; ${detail}` : ""}`);
}

test("history panel switches between its filtered list and full-height details, restores sessions, and pages older sessions", async () => {
  const h = makeHarness();
  h.view.init({}, h.cx);
  assert.equal(h.view.search.focusCalls, 0, "hidden stack children do not take keyboard focus on mount");
  const firstLoad = h.tasks.shift();
  assert.ok(firstLoad);
  h.tasks.length = 0; // discard the never-resolving nextCommand listener in this focused harness
  await firstLoad(h.cx);
  assert.equal(h.view.sessions.length, 100);
  const firstList = h.execCalls.find((call) => call.args[0].endsWith("history-cli.mjs") && call.args[1] === "list");
  assert.equal(firstList.args[firstList.args.indexOf("--cwd") + 1], "/repo-root");

  const listCalls = () => h.execCalls.filter((call) => call.args[0].endsWith("history-cli.mjs") && call.args[1] === "list").length;
  const beforeTyping = listCalls();
  h.view.search.set_value("Needle");
  h.view.search.handlers.change(null, h.cx);
  assert.equal(h.view.filteredSessions().length, 1);
  assert.equal(listCalls(), beforeTyping, "typing filters the in-memory list without rescanning provider directories");

  const originalFilteredSessions = h.view.filteredSessions.bind(h.view);
  let filterCalls = 0;
  h.view.filteredSessions = () => { filterCalls++; return originalFilteredSessions(); };
  h.view.render();
  assert.equal(filterCalls, 1, "each list render computes the filtered sessions once for the count, rows, and empty state");
  h.view.filteredSessions = originalFilteredSessions;
  const firstRow = "history-claude-session-quoted";
  h.events.get(`${firstRow}:hover`)(true, h.cx);
  h.view.render();
  const quickChatId = "history-row-chat-claude:claude-session-quoted";
  const stopsBeforeQuickRestore = h.cx.stopPropagationCalls;
  h.events.get(quickChatId)(null, h.cx);
  assert.equal(h.cx.stopPropagationCalls, stopsBeforeQuickRestore + 1, "quick restore stops the row click from opening details");
  await waitFor(() => h.runCalls.length === 1);
  assert.equal(h.view.selected, null, "the row quick action restores directly without opening the detail view");

  h.view.search.set_value("");
  h.view.search.handlers.change(null, h.cx);
  const initialPreviewScroll = h.view.previewScroll;
  h.view.select(h.first, h.cx);
  const firstPreviewScroll = h.view.previewScroll;
  assert.notEqual(firstPreviewScroll, initialPreviewScroll, "selecting a session starts with a fresh transcript scroll handle");
  await h.runNextTask();
  h.view.select(h.view.sessions[1], h.cx);
  const secondPreviewScroll = h.view.previewScroll;
  assert.notEqual(secondPreviewScroll, firstPreviewScroll, "switching sessions does not reuse the previous transcript position");
  await h.runNextTask();
  h.view.select(h.first, h.cx);
  assert.notEqual(h.view.previewScroll, secondPreviewScroll);
  await h.runNextTask();
  const previewCall = h.execCalls.find((call) => call.args[0].endsWith("history-cli.mjs") && call.args[1] === "preview");
  assert.equal(previewCall.args[previewCall.args.indexOf("--ref") + 1], h.first.sessionRef);
  assert.equal(h.view.preview.turns[0].text, "Needle preview");

  h.events.clear();
  h.view.render();
  assert.ok(h.events.has("history-back"), "selected sessions render the detail view with a back action");
  assert.ok(!h.events.has("history-provider-all"), "the detail view replaces the list instead of splitting the panel");
  assert.ok(h.events.has("history-detail-title:whitespace_normal"), "detail titles may wrap to fit a narrow sidebar");
  assert.ok(!h.events.has("history-detail-title:truncate"), "only list titles are forced to one line");
  h.events.get("history-open-chat")(null, h.cx);
  await waitFor(() => h.runCalls.length === 2);
  assert.equal(h.runCalls[1].name, "tab.new");
  assert.equal(h.runCalls[1].args.space, "space-1");
  assert.equal(h.runCalls[1].args.mod, "chat");
  assert.equal(h.runCalls[1].args.props.provider, "claude");
  assert.equal(h.runCalls[1].args.props.cwd, "/repo-root");
  assert.equal(h.runCalls[1].args.props.session, h.first.sessionRef);

  h.view.render();
  h.events.get("history-open-terminal")(null, h.cx);
  await waitFor(() => h.runCalls.length === 3, JSON.stringify({ notifications: h.notifications, exec: h.execCalls, spaces: h.view.scopeKey }));
  assert.deepEqual(h.runCalls[2].args.argv, ["/custom/claude", "--resume", h.first.id]);
  const stateCall = h.execCalls.find((call) => call.args[0].endsWith("state-cli.mjs") && JSON.parse(call.args[2]).kind === "agent");
  assert.deepEqual({ sessionId: JSON.parse(stateCall.args[2]).sessionId, sessionFile: JSON.parse(stateCall.args[2]).sessionFile }, {
    sessionId: h.first.id, sessionFile: h.first.sessionRef,
  });

  h.events.get("history-back")(null, h.cx);
  assert.equal(h.view.selected, null, "back clears the selected session and returns to the list");
  h.events.clear();
  h.view.render();
  assert.ok(h.events.has("history-provider-all"), "back returns to the searchable, filterable list");
  assert.ok(!h.events.has("history-back"));
  h.view.render();
  h.events.get("history-load-more")(null, h.cx);
  await h.runNextTask();
  assert.equal(h.view.limit, 200);
  assert.equal(h.view.sessions.length, 200);
  h.view.render();
  h.events.get("history-load-more")(null, h.cx);
  await h.runNextTask();
  assert.equal(h.view.limit, 300);
  assert.equal(h.view.sessions.length, 205, "older sessions beyond the first page remain reachable");

  h.view.render();
  h.events.get("history-provider-codex")(null, h.cx);
  await h.runNextTask();
  const filteredList = h.execCalls.filter((call) => call.args[0].endsWith("history-cli.mjs") && call.args[1] === "list").at(-1);
  assert.equal(filteredList.args[filteredList.args.indexOf("--provider") + 1], "codex");
  assert.equal(filteredList.args[filteredList.args.indexOf("--limit") + 1], "100", "provider changes reset the browse limit");

  h.setSpaces([
    { id: "space-1", active: false, folder: "/space-folder" },
    { id: "space-2", active: true, folder: "/fallback-root" },
  ]);
  h.setRoots({ "space-1": { path: "/repo-root" } });
  h.view.search.set_value("");
  h.view.search.handlers.change(null, h.cx);
  h.view.tick(h.cx);
  await h.runNextTask();
  const switchedList = h.execCalls.filter((call) => call.args[0].endsWith("history-cli.mjs") && call.args[1] === "list").at(-1);
  assert.equal(switchedList.args[switchedList.args.indexOf("--cwd") + 1], "/fallback-root", "a space without a saved ROOTS entry uses space.folder");
  assert.equal(h.view.sessions.length, 1);

  h.view.openChat(h.switchedSpace);
  await waitFor(() => h.runCalls.length === 4);
  assert.equal(h.runCalls[3].args.space, "space-2", "restore targets the space used to list the session");
  assert.equal(h.runCalls[3].args.props.session, h.switchedSpace.sessionRef);
  h.view.openTerminal(h.switchedSpace);
  await waitFor(() => h.runCalls.length === 5);
  assert.deepEqual(h.runCalls[4].args.argv, ["/usr/bin/codex", "--profile", "work", "resume", h.switchedSpace.id]);
  const codexStateCall = h.execCalls.filter((call) => call.args[0].endsWith("state-cli.mjs") && JSON.parse(call.args[2]).kind === "agent").at(-1);
  assert.deepEqual({ sessionId: JSON.parse(codexStateCall.args[2]).sessionId, sessionFile: JSON.parse(codexStateCall.args[2]).sessionFile }, {
    sessionId: h.switchedSpace.id, sessionFile: h.switchedSpace.sessionRef,
  });
});

test("history terminal restore passes an Agy ID and reference to the real state CLI", async () => {
  const h = makeHarness();
  const session = {
    id: "agy-explicit-conversation-id",
    provider: "agy",
    cwd: "/repo-root",
    title: "Agy session",
    sessionRef: "/agy/conversation-from-reference.db",
  };

  h.view.openTerminal(session);
  await waitFor(() => h.runCalls.length === 1);

  assert.deepEqual(h.runCalls[0].args.argv, ["/usr/bin/agy", "--conversation", session.id]);
  const stateCall = h.execCalls.find((call) => call.args[0].endsWith("state-cli.mjs"));
  assert.deepEqual({ sessionId: JSON.parse(stateCall.args[2]).sessionId, sessionFile: JSON.parse(stateCall.args[2]).sessionFile }, {
    sessionId: session.id, sessionFile: session.sessionRef,
  });
});

test("history panel renders full-color provider SVGs as image elements", () => {
  const calls = [];
  const track = (kind) => (path) => {
    const entry = { kind, path };
    calls.push(entry);
    return makeBuilder(new Map());
  };
  const { providerIcon } = loadPanel({
    View: class View {},
    div: () => makeBuilder(new Map()),
    image: track("image"),
    svg: track("svg"),
    h_flex: () => makeBuilder(new Map()),
    v_flex: () => makeBuilder(new Map()),
    InputState: { new: () => inputState() },
    Input: { new: () => makeBuilder(new Map()) },
    ScrollHandle: { new: () => ({}) },
    appHome: () => "/isolated",
    exec: async () => ({ code: 0, stdout: "" }),
    nextCommand: () => new Promise(() => {}),
    notify: () => {},
    readTextFile: async () => null,
    run: () => {},
    shared: () => null,
    spaces: () => [],
    theme: () => ({}),
    checking: () => true,
  });

  for (const id of ["claude", "codex", "agy"]) {
    providerIcon(id, 15, "#888");
  }
  providerIcon("pi", 15, "#888");

  assert.deepEqual(calls, [
    { kind: "image", path: "mods/chat/icons/providers/claude.svg" },
    { kind: "image", path: "mods/chat/icons/providers/codex.svg" },
    { kind: "image", path: "mods/chat/icons/providers/agy.svg" },
    { kind: "svg", path: "mods/chat/icons/providers/pi.svg" },
  ]);
});

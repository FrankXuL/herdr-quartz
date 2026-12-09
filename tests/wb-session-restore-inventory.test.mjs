import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { captureInventory } from "../mods/wb-session-restore/inventory.js";
import { readHerdrLayout } from "../mods/wb-session-restore/state-cli.mjs";

const block = (id, content, extra = {}) => ({ id, type: "block", content, ...extra });

function fixture({ machines = [{ name: null, layout: "ready" }], spaces = [], panes = [], terminals = [], doc = { spaces: [] }, list = { code: 0, stdout: JSON.stringify({ terminals: [] }) }, machineList = { code: 0, stdout: JSON.stringify({ machines: [] }) }, gets = {}, registries = {}, node = "node", lookupResults = [] } = {}) {
  const calls = { hc: [], exec: [], reads: [] };
  const api = {
    appHome: () => "/app",
    node,
    machines: () => machines,
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    readTextFile: async (file) => {
      calls.reads.push(file);
      return registries[file] ?? null;
    },
    hc: async (args) => {
      calls.hc.push(args);
      if (args[0] === "ls") return list;
      if (args[0] === "machine" && args[1] === "ls") return machineList;
      const value = gets[args[1]];
      return value ? { code: 0, stdout: JSON.stringify(value) } : { code: 1, stderr: "not found" };
    },
    exec: async (command, args) => {
      calls.exec.push({ command, args });
      if (args[1] === "layout") return { code: 0, stdout: JSON.stringify(doc) };
      if (args[1] === "tui-session") return { code: 0, stdout: JSON.stringify(lookupResults.length ? lookupResults.shift() : { sessionId: "tui-session" }) };
      return { code: 1, stderr: "unexpected state-cli operation" };
    },
  };
  return { api, calls };
}

test("inventory requires the local layout ready row before making liveness decisions", async () => {
  const { api, calls } = fixture({ machines: [{ name: null, layout: "loading" }] });
  const result = await captureInventory(api);
  assert.equal(result.ready, false);
  assert.equal(result.snapshot, null);
  assert.equal(result.liveTerminals, null);
  assert.deepEqual(calls.hc, []);
  assert.deepEqual(calls.exec, []);
});

test("inventory reads only current pane, matching Chat host, and saved process terminal metadata", async () => {
  const doc = { spaces: [{ id: "s", folder: "/repo", tabs: [{ id: "t", root: {
    id: "root", type: "row", children: [
      block("agent-pane", { terminal: "agent-term" }),
      block("chat-pane", { mod: "chat", props: { chat: "c-one", provider: "codex", cwd: "/repo" } }),
      block("host-node", { terminal: "chat-host" }, { hidden: true }),
    ],
  } }] }] };
  const spaces = [{ id: "s", name: "Repo", folder: "/repo", machine: null, active: true, tabs: [{ id: "t", name: "Agents", active: true }] }];
  const terminals = [
    { address: "chat-host", state: "live", labels: { "herdr-chat.chat": "c-one", "herdr-chat.role": "host" } },
    { address: "unrelated", state: "live" },
  ];
  const terminalInfo = (address, pid, created, foreground = {}) => ({
    address, state: "live", pid, created_ms: created, foreground: { pid: pid + 1, cwd: "/repo", argv: ["codex"], ...foreground },
    status: { app: "codex" },
  });
  const listing = { terminals: [
    { address: "agent-term", state: "live", cwd: "/repo" },
    { address: "chat-host", state: "live", cwd: "/repo" },
    { address: "saved-term", state: "live", cwd: "/repo" },
    { address: "unrelated", state: "live", cwd: "/repo" },
  ], machines: [] };
  const { api, calls } = fixture({
    spaces,
    panes: [
      { pane: "agent-pane", tab: "t", terminal: "agent-term", cwd: "/repo" },
      { pane: "chat-pane", tab: "t", mod: "chat" },
    ],
    terminals,
    doc,
    list: { code: 0, stdout: JSON.stringify(listing) },
    gets: {
      "agent-term": terminalInfo("agent-term", 101, 11),
      "chat-host": { ...terminalInfo("chat-host", 201, 12), labels: { "herdr-chat.chat": "c-one", "herdr-chat.role": "host" } },
      "saved-term": terminalInfo("saved-term", 301, 13),
    },
    registries: { "/app/data/herdr-chat/chats/c-one.json": JSON.stringify({
      chat: "c-one", terminal: "chat-host", provider: "codex", cwd: "/repo", sessionFile: "/sessions/chat.jsonl",
    }) },
  });
  const savedSnapshot = { spaces: [{ machine: null, tabs: [{ panes: [{ process: { terminal: "saved-term" } }] }] }] };
  const result = await captureInventory(api, { savedSnapshot });

  assert.equal(result.ready, true);
  assert.deepEqual(calls.hc.filter((args) => args[0] === "get").map((args) => args[1]).sort(), ["agent-term", "chat-host", "saved-term"].sort());
  assert.deepEqual(result.liveTerminals.map((terminal) => terminal.address).sort(), ["agent-term", "chat-host", "saved-term"].sort());
  assert.equal(result.snapshot.spaces[0].tabs[0].panes.length, 2);
  const chat = result.snapshot.spaces[0].tabs[0].panes.find((pane) => pane.kind === "chat");
  assert.equal(chat.sessionFile, "/sessions/chat.jsonl");
  assert.deepEqual(chat.process, { terminal: "chat-host", pid: 201, foregroundPid: 202, createdAt: 12 });
  const agent = result.snapshot.spaces[0].tabs[0].panes.find((pane) => pane.kind === "agent");
  assert.equal(agent.sessionId, "tui-session");
  assert.ok(!result.liveTerminals.some((terminal) => terminal.address === "unrelated"));
  assert.ok(calls.exec.some(({ args }) => args[1] === "tui-session"));
  assert.deepEqual(calls.reads, ["/app/data/herdr-chat/chats/c-one.json"]);
});

test("a successful empty terminal list is authoritative, while an hc ls failure is unknown", async () => {
  const empty = fixture();
  const emptyResult = await captureInventory(empty.api);
  assert.equal(emptyResult.ready, true);
  assert.deepEqual(emptyResult.liveTerminals, []);

  const failed = fixture({ list: { code: 1, stderr: "core unavailable" } });
  const failedResult = await captureInventory(failed.api);
  assert.equal(failedResult.ready, false);
  assert.equal(failedResult.liveTerminals, null);
  assert.equal(failedResult.snapshot, null);
});

test("an Agy lookup miss is retried on the next inventory capture for the same process", async () => {
  const spaces = [{ id: "s", name: "Agy", folder: "/repo", machine: null, active: true, tabs: [{ id: "t", name: "Agy", active: true }] }];
  const doc = { spaces: [{ id: "s", folder: "/repo", tabs: [{ id: "t", root: block("agy-pane", { terminal: "agy-term" }) }] }] };
  const terminal = {
    address: "agy-term", state: "live", pid: 41, created_ms: 410,
    foreground: { pid: 42, cwd: "/repo", argv: ["agy"] }, status: { app: "agy" },
  };
  const { api, calls } = fixture({
    spaces,
    panes: [{ pane: "agy-pane", tab: "t", terminal: "agy-term", cwd: "/repo" }],
    terminals: [terminal], doc,
    list: { code: 0, stdout: JSON.stringify({ terminals: [terminal], machines: [] }) },
    node: "/runtime/node",
    lookupResults: [null, { sessionId: "agy conversation" }],
  });
  const lookupCache = new Map();

  const first = await captureInventory(api, { lookupCache });
  const second = await captureInventory(api, { lookupCache });

  assert.equal(first.ready, true);
  assert.equal(first.snapshot.spaces[0].tabs[0].panes[0].sessionId, undefined);
  assert.equal(second.ready, true);
  assert.equal(second.snapshot.spaces[0].tabs[0].panes[0].sessionId, "agy conversation");
  const lookups = calls.exec.filter(({ args }) => args[1] === "tui-session");
  assert.equal(lookups.length, 2);
  assert.ok(calls.exec.every(({ command }) => command === "/runtime/node"));
});

test("remote workspaces require the matching machine to be connected", async () => {
  const spaces = [{ id: "remote", name: "Remote", folder: "/repo", machine: "build-box", active: true, tabs: [{ id: "t", name: "Shell" }] }];
  const doc = { spaces: [{ id: "remote", tabs: [{ id: "t", root: block("p", { terminal: "build-box/t42" }) }] }] };
  const options = {
    spaces,
    panes: [{ pane: "p", tab: "t", terminal: "build-box/t42", cwd: "/repo" }],
    doc,
    list: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "build-box/t42", state: "live" }] }) },
    machineList: { code: 0, stdout: JSON.stringify({ machines: [{ name: "build-box", state: "connected" }] }) },
    gets: { "build-box/t42": { address: "build-box/t42", state: "live", pid: 42, created_ms: 420, foreground: { pid: 43, cwd: "/repo", argv: ["zsh"] } } },
  };
  const connected = fixture(options);
  const ready = await captureInventory(connected.api);
  assert.equal(ready.ready, true);
  assert.ok(connected.calls.hc.some((args) => args[0] === "machine" && args[1] === "ls"));
  assert.equal(ready.snapshot.spaces[0].machine, "build-box");

  const disconnected = fixture({ ...options, machineList: { code: 0, stdout: JSON.stringify({ machines: [{ name: "build-box", state: "unreachable" }] }) } });
  const notReady = await captureInventory(disconnected.api);
  assert.equal(notReady.ready, false);
  assert.equal(notReady.reason, "remote-machine-not-ready");
  assert.equal(disconnected.calls.hc.filter((args) => args[0] === "get").length, 0);
});

test("the embedded inventory imports no Node builtins or the Node CLI", async () => {
  const source = await fs.readFile(new URL("../mods/wb-session-restore/inventory.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\s+.*from\s+["']node:/m);
  assert.doesNotMatch(source, /from\s+["']\.\/state-cli\.mjs["']/);
});

test("the layout CLI sends doc.get over hc connect stdin without a shell or temporary file", async () => {
  const appHome = await fs.mkdtemp(path.join(os.tmpdir(), "wb-session-layout-"));
  try {
    await fs.mkdir(path.join(appHome, "mods", "chat"), { recursive: true });
    await fs.writeFile(path.join(appHome, "mods", "chat", "config.json"), JSON.stringify({ hc: "/custom/hc" }));
    let invoked;
    const doc = { spaces: [{ id: "s", tabs: [] }] };
    const value = await readHerdrLayout(appHome, {
      runInput: async (command, args, input) => {
        invoked = { command, args, input };
        return { code: 0, stdout: `${JSON.stringify({ id: 1, result: {} })}\n${JSON.stringify({ id: 2, result: { value: doc } })}\n` };
      },
    });
    assert.deepEqual(invoked.args, ["connect"]);
    assert.equal(invoked.command, "/custom/hc");
    assert.match(invoked.input, /"method":"hello"/);
    assert.match(invoked.input, /"method":"doc.get","params":\{"name":"herdr-app"\}/);
    assert.deepEqual(value, doc);
  } finally {
    await fs.rm(appHome, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

const records = [
  { id: "pi", label: "Pi", icon: "pi", tint: true, shortcutLetter: "p", installed: false, resolvedCommand: null },
  { id: "claude", label: "Claude Code", icon: "claude", shortcutLetter: "c", herdrApp: "claude-code", installed: false, resolvedCommand: null },
  { id: "codex", label: "Codex", icon: "codex", shortcutLetter: "x", installed: false, resolvedCommand: "/opt/codex" },
  { id: "myflicker", label: "MyFlicker", icon: "myflicker", tint: false, shortcutLetter: "m", installed: true, resolvedCommand: "/opt/myflicker" },
  { id: "custom-acp", label: "Acme Assistant", icon: null, shortcutLetter: "q", installed: true, resolvedCommand: "/opt/acme" },
  { id: "custom-agent", label: "", icon: null, shortcutLetter: "", installed: true, resolvedCommand: "/opt/custom-agent" },
  { id: "unavailable", label: "Unavailable", icon: null, installed: false, resolvedCommand: null },
];

function loadNewChat(dependencies) {
  const source = readFileSync(new URL("../mods/new-chat/main.js", import.meta.url), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/^export default class /gm, "class ")
    .replace(/^export\s+/gm, "");
  const names = [
    "View", "div", "image", "svg", "v_flex", "h_flex", "appHome", "closeOverlay", "exec", "focused", "hc",
    "knownAgents", "nextCommand", "notify", "openOverlay", "panes", "props", "readTextFile", "run", "setShared",
    "shared", "spaces", "terminals", "theme", "fs", "randomBytes", "randomUUID", "os", "UpdateQuestion",
    "checkHosts", "checkRelease", "checkRunning", "captureSplitOrigin", "splitNewChat", "providerChoices",
    "readProviderRegistry",
  ];
  const values = {
    View: class {}, div() {}, image() {}, svg() {}, v_flex() {}, h_flex() {},
    appHome: () => "/app", closeOverlay() {}, exec: dependencies.exec, focused: () => null, hc: async () => ({ code: 0, stdout: "{}", stderr: "" }),
    knownAgents: dependencies.knownAgents ?? (async () => [{ key: "pi", installed: true }, { key: "claude-code", installed: false }, { key: "codex", installed: false }]),
    nextCommand: dependencies.nextCommand ?? (async () => { throw new Error("end command loop"); }), notify() {}, openOverlay() {}, panes: () => [], props: dependencies.props ?? (() => ({})),
    readTextFile: dependencies.readTextFile, run: dependencies.run ?? (() => {}), setShared() {}, shared: () => null, spaces: () => [], terminals: () => [], theme: () => ({}),
    fs: dependencies.fs ?? fs, randomBytes, randomUUID, os, UpdateQuestion: class {}, checkHosts: async () => true, checkRelease: async () => {},
    checkRunning: async () => false, captureSplitOrigin: () => null, splitNewChat: dependencies.splitNewChat ?? (async () => ({})),
    providerChoices: dependencies.providerChoices, readProviderRegistry: dependencies.readProviderRegistry,
  };
  const module = new Function(...names, `${source}\nreturn { NewChat };`)(...names.map((name) => values[name]));
  return module.NewChat;
}

function loadProviderHelpers() {
  const source = readFileSync(new URL("../mods/new-chat/providers.js", import.meta.url), "utf8")
    .replace(/^export\s+/gm, "");
  return new Function(`${source}\nreturn { providerChoices, readProviderRegistry };`)();
}

async function mountLauncher({ registryRecords = records, runCalls = [], splitCalls = [] } = {}) {
  const calls = [];
  const tasks = [];
  const readTextFile = async (path) => path.endsWith("/mods/chat/config.json")
    ? JSON.stringify({ host: "/unused/host", node: "/runtime/node" })
    : null;
  const exec = async (command, args) => {
    calls.push({ command, args });
    if (args.some((arg) => arg.endsWith("/data/quartz/providers/registry.mjs"))) {
      return { code: 0, stdout: JSON.stringify(registryRecords), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const NewChat = loadNewChat({
    exec,
    readTextFile,
    run: (...args) => runCalls.push(args),
    splitNewChat: async (provider) => { splitCalls.push(provider); },
    fs: { mkdir: async () => {}, writeFile: async () => {} },
    ...loadProviderHelpers(),
  });
  const view = new NewChat();
  const cx = {
    spawn: (task) => tasks.push(task),
    timer: { after() {}, every() {} },
    focus_handle: () => ({ focus() {} }),
    notify() {},
  };
  view.init({}, cx);
  await Promise.allSettled(tasks.map((task) => task(cx)));
  return { view, cx, tasks, calls, runCalls, splitCalls };
}

test("launcher loads Registry providers, keeps known or executable agents, and applies display fallbacks", async () => {
  const { view, calls } = await mountLauncher();

  assert.deepEqual(view.visible().map(({ id, label, icon, letter }) => ({ id, label, icon, letter })), [
    { id: "pi", label: "Pi", icon: "pi", letter: "p" },
    { id: "codex", label: "Codex", icon: "codex", letter: "x" },
    { id: "myflicker", label: "MyFlicker", icon: "myflicker", letter: "m" },
    { id: "custom-acp", label: "Acme Assistant", icon: null, letter: "q" },
    { id: "custom-agent", label: "Custom Agent", icon: null, letter: "" },
    { id: "terminal", label: "Terminal", icon: "terminal", letter: "t" },
  ]);
  assert.ok(calls.some(({ command, args }) => command === "/runtime/node" && args[0] === "/app/data/quartz/providers/registry.mjs"
    && args.slice(1).join(" ") === "providers --app-home /app"), "the launcher reads the shared Registry through its installed loader");
});

test("Registry provider ids open the matching Chat and split actions", async () => {
  for (const provider of ["pi", "myflicker", "custom-acp"]) {
    const runCalls = [];
    const { view, cx, tasks, splitCalls } = await mountLauncher({ runCalls });
    const index = view.visible().findIndex((choice) => choice.id === provider);

    view.open(index, cx);
    await tasks.at(-1)(cx);
    const tab = runCalls.find(([command]) => command === "tab.new");
    assert.equal(tab?.[1]?.props?.provider, provider, `${provider} opens a Chat with its Registry id`);

    const splitRunCalls = [];
    const splitLauncher = await mountLauncher({ runCalls: splitRunCalls, splitCalls });
    const splitIndex = splitLauncher.view.visible().findIndex((choice) => choice.id === provider);
    splitLauncher.view.split(splitIndex, splitLauncher.cx);
    await splitLauncher.tasks.at(-1)(splitLauncher.cx);
    assert.equal(splitCalls.at(-1), provider, `${provider} reaches the right-split action`);
  }
});

test("always-on provider commands route dynamic Registry ids to Chat", async () => {
  const runCalls = [];
  const tasks = [];
  const commands = ["custom-acp"];
  const NewChat = loadNewChat({
    ...loadProviderHelpers(),
    exec: async (_command, args) => args[0].endsWith("registry.mjs")
      ? { code: 0, stdout: JSON.stringify(records), stderr: "" }
      : { code: 0, stdout: "", stderr: "" },
    readTextFile: async (path) => path.endsWith("/mods/chat/config.json") ? JSON.stringify({ node: "/runtime/node" }) : null,
    run: (...args) => runCalls.push(args),
    fs: { mkdir: async () => {}, writeFile: async () => {} },
    props: () => ({ role: "commands" }),
    nextCommand: async () => {
      const command = commands.shift();
      if (command) return command;
      throw new Error("end command loop");
    },
  });
  const view = new NewChat();
  const cx = { spawn: (task) => tasks.push(task), timer: { after() {}, every() {} }, focus_handle: () => ({ focus() {} }), notify() {} };

  view.init({}, cx);
  await tasks[0](cx);
  await Promise.allSettled([tasks[1](cx)]);

  assert.equal(runCalls.find(([command]) => command === "tab.new")?.[1]?.props?.provider, "custom-acp");
});

function loadChatUtil(dependencies) {
  const source = readFileSync(new URL("../mods/chat/util.js", import.meta.url), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/^export\s+/gm, "");
  const element = (kind) => (path) => ({
    kind,
    path,
    size(value) { this.sizeValue = value; return this; },
    flex_none() { return this; },
  });
  const names = ["div", "image", "svg", "h_flex", "appHome", "settings", "randomBytes", "randomUUID", "exec", "readTextFile", "shared", "setShared"];
  const values = [
    () => ({}), element("image"), element("svg"), () => ({}), () => "/app", () => ({}), randomBytes, randomUUID,
    dependencies.exec, dependencies.readTextFile, dependencies.shared, dependencies.setShared,
  ];
  return new Function(...names, `${source}\nreturn { PROVIDERS, PROVIDER_NAMES, providerIcon, providerFromAgentKey, providerRegistryReady };`)(...values);
}

test("Chat loads overridden names and provider icons from Registry with an empty launcher cache", async () => {
  const cache = new Map();
  const calls = [];
  const registry = [
    { id: "pi", label: "My Pi", icon: "pi", tint: true, shortcutLetter: "p", installed: true, resolvedCommand: "/opt/pi" },
    { id: "claude", label: "My Claude", icon: "claude", herdrApp: "claude-code", command: "claude", installed: true, resolvedCommand: "/opt/claude" },
    { id: "agy", label: "Agy", icon: "agy", herdrApp: "antigravity", command: "agy", installed: true, resolvedCommand: "/opt/agy" },
    { id: "myflicker", label: "MyFlicker", icon: "myflicker", tint: false, shortcutLetter: "m", installed: true, resolvedCommand: "/opt/myflicker" },
    { id: "custom-acp", label: "Acme Assistant", icon: "codex", tint: false, command: "/opt/acme/acme-agent", installed: true, resolvedCommand: "/opt/acme/acme-agent" },
  ];
  const util = loadChatUtil({
    exec: async (command, args) => {
      calls.push({ command, args });
      return { code: 0, stdout: JSON.stringify(registry), stderr: "" };
    },
    readTextFile: async (path) => path.endsWith("/mods/chat/config.json") ? JSON.stringify({ node: "/runtime/node" }) : null,
    shared: (key) => cache.get(key),
    setShared: (key, value) => cache.set(key, value),
  });

  assert.equal(util.PROVIDER_NAMES["custom-acp"], undefined);
  assert.equal(util.providerFromAgentKey("claude-code"), null, "a cold synchronous lookup has no aliases before Registry load completes");
  assert.equal(util.providerIcon("myflicker", 18).path, "mods/chat/icons/terminal.svg");
  await util.providerRegistryReady();

  assert.equal(util.PROVIDER_NAMES.pi, "My Pi");
  assert.equal(util.PROVIDER_NAMES["custom-acp"], "Acme Assistant");
  assert.equal(util.PROVIDERS.includes("custom-acp"), true);
  assert.equal(util.providerFromAgentKey("claude"), "claude");
  assert.equal(util.providerFromAgentKey("claude-code"), "claude");
  assert.equal(util.providerFromAgentKey("antigravity"), "agy");
  assert.equal(util.providerFromAgentKey("myflicker"), "myflicker");
  assert.equal(util.providerFromAgentKey("acme-agent"), "custom-acp");
  assert.equal(util.providerFromAgentKey("/opt/acme/acme-agent"), "custom-acp");
  assert.equal(util.providerFromAgentKey("unknown-agent"), null);
  assert.equal(calls.length, 1, "the shared Registry cache prevents a second CLI read");
  assert.deepEqual(calls[0], {
    command: "/runtime/node",
    args: ["/app/data/quartz/providers/registry.mjs", "providers", "--app-home", "/app"],
  });
  const myflicker = util.providerIcon("myflicker", 18);
  assert.deepEqual({ kind: myflicker.kind, path: myflicker.path, size: myflicker.sizeValue }, {
    kind: "image", path: "mods/chat/icons/providers/myflicker.svg", size: 18,
  });
  assert.equal(util.providerIcon("custom-acp", 14).path, "mods/chat/icons/providers/codex.svg");
  assert.equal(util.providerIcon("unknown-agent", 14).path, "mods/chat/icons/terminal.svg");
});

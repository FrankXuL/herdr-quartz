import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { providerStatuses } from "../runtime/providers/registry.mjs";

const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

const [connectionSource, storeSource, utilSource, delegationSource] = await Promise.all([
  readFile(new URL("../mods/chat/connection.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/store.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/util.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/delegation.js", import.meta.url), "utf8"),
]);
const { DelegationController } = new Function("randomUUID", `${moduleBody(delegationSource)}\nreturn { DelegationController };`)(randomUUID);

function loadRuntime({ appHome = "/app", config = {}, settings = {}, agents = [], hcResult, registryRecords = null, registryGate = null, onRegistryStart = null } = {}) {
  const files = new Map([
    [`${appHome}/mods/chat/config.json`, JSON.stringify(config)],
    [`${appHome}/data/herdr-chat/settings.json`, JSON.stringify(settings)],
  ]);
  const started = [];
  const links = [];
  const registryCalls = [];
  const records = registryRecords ?? providerStatuses({ appHome }).map((provider) => ({ ...provider, installed: false, resolvedCommand: null }));
  const registryCache = new Map();
  const clock = { value: 1_000 };
  const link = new FakeLink();
  const readTextFile = async (path) => {
    if (files.has(path)) return files.get(path);
    if (path.includes("/chats/")) return JSON.stringify({ chat: path.split("/").at(-1).replace(/\.json$/, ""), pid: 41, port: 4171, token: "secret" });
    return null;
  };
  const exec = async (command, args) => {
    registryCalls.push({ command, args });
    if ((command !== config.node && command !== "node")
      || args[0] !== `${appHome}/data/quartz/providers/registry.mjs`
      || args[1] !== "providers" || args[2] !== "--app-home" || args[3] !== appHome) {
      return { code: 1, stdout: "", stderr: "unexpected command" };
    }
    onRegistryStart?.();
    if (registryGate) await registryGate;
    return { code: 0, stdout: JSON.stringify(records), stderr: "" };
  };
  const util = new Function(
    "svg", "image", "div", "h_flex", "appHome", "exec", "readTextFile", "settings", "setShared", "shared", "randomBytes", "randomUUID",
    `${moduleBody(utilSource)}\nreturn { MOD, PROVIDERS, DEFAULT_PROVIDER, hexId, message, typedText, providerFromAgentKey, providerRegistryReady };`,
  )(
    () => ({}), () => ({}), () => ({}), () => ({}), () => appHome,
    exec, readTextFile, () => ({}), (key, value) => registryCache.set(key, value), (key) => registryCache.get(key), randomBytes, randomUUID,
  );
  const { Store } = new Function("typedText", `${moduleBody(storeSource)}\nreturn { Store };`)(util.typedText);
  let knownAgentsCalls = 0;
  const connection = new Function(
    "appHome", "hc", "knownAgents", "readTextFile", "terminals", "openLink", "Store",
    "DEFAULT_PROVIDER", "MOD", "PROVIDERS", "hexId", "message", "typedText", "providerFromAgentKey", "providerRegistryReady", "Date",
    `${moduleBody(connectionSource)}\nreturn { delegationAdapter, Connection, NotTaken, readConfig };`,
  )(
    () => appHome,
    async (args) => {
      started.push(args);
      return hcResult ?? { code: 0, stdout: JSON.stringify({ address: "t-parent child" }), stderr: "" };
    },
    async () => {
      knownAgentsCalls += 1;
      return typeof agents === "function" ? agents() : agents;
    },
    readTextFile,
    () => [],
    async () => { links.push(link); return link; },
    Store,
    util.DEFAULT_PROVIDER,
    util.MOD,
    util.PROVIDERS,
    util.hexId,
    util.message,
    util.typedText,
    util.providerFromAgentKey,
    util.providerRegistryReady,
    { now: () => clock.value },
  );
  return { ...connection, files, started, links, link, appHome, clock, registryCalls, knownAgentsCalls: () => knownAgentsCalls, providerRegistryReady: util.providerRegistryReady };
}

class FakeLink {
  constructor() {
    this.sent = [];
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.onSend = null;
    this.push([
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", editorText: null }, items: [] },
    ]);
  }

  push(records) {
    const lines = records.map((record) => JSON.stringify(record));
    const waiter = this.waiters.shift();
    if (waiter) waiter(lines);
    else this.queue.push(lines);
  }

  async send(record) {
    this.sent.push(record);
    this.onSend?.(record);
  }

  async next() {
    if (this.queue.length) return this.queue.shift();
    if (this.closed) return null;
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close() {
    this.closed = true;
    for (const resolve of this.waiters.splice(0)) resolve(null);
  }

  respond(id, data = {}, ok = true) { this.push([{ t: "res", id, ok, data }]); }
  patch(seq, state = {}, upsert = [], remove = []) { this.push([{ t: "patch", seq, state, upsert, remove }]); }
}

function fakeCx(clock = { value: 1_000 }) {
  const tasks = [];
  return {
    tasks,
    spawn(fn) { const task = Promise.resolve().then(() => fn(this)); tasks.push(task); return task; },
    sleep: async (ms = 0) => { clock.value += Number(ms) || 1; },
    timer: {
      every: () => ({ cancel() {} }),
      after: () => ({ cancel() {} }),
    },
  };
}

function config({ host = "/app/bin/herdr-chat-subagent.mjs", node = "/opt/node", hc = "/opt/hc", ...commands } = {}) {
  return { host, node, hc, ...commands };
}

async function startDelegatedHost(runtime, { id = "chat-0123456789", provider = "codex", parentTerminal = "t-main", cwd = "/work/tree", onUpdate = () => {} } = {}) {
  await runtime.providerRegistryReady();
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd, parentTerminal });
  const host = await adapter.startHost({ id, provider, label: `${provider} #1`, onUpdate });
  return { host, cx };
}

async function until(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${description}`);
}

function request(link, op, occurrence = 0) {
  return link.sent.filter((record) => record.t === "req" && record.op === op)[occurrence];
}

async function observeWithin(promise, ms = 100) {
  let timer;
  const outcome = await Promise.race([
    promise.then((value) => ({ state: "fulfilled", value }), (error) => ({ state: "rejected", error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ state: "pending" }), ms); }),
  ]);
  clearTimeout(timer);
  return outcome;
}

async function settleWithin(promise, description, ms = 100) {
  const outcome = await observeWithin(promise, ms);
  assert.notEqual(outcome.state, "pending", `${description} did not settle`);
  return outcome;
}

test("native installed agents can start with their PATH default and delegated hc labels", async () => {
  const runtime = loadRuntime({
    config: config(),
    agents: [{ key: "codex", installed: true }, { key: "claude", installed: false }],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  assert.deepEqual(await adapter.installedProviders(), ["codex"]);
  const host = await adapter.startHost({ id: "child-test-1", provider: "codex", label: "Codex #1", onUpdate() {} });
  assert.ok(host);
  const argv = runtime.started[0];
  assert.equal(argv[0], "run");
  assert.equal(argv[argv.indexOf("--parent") + 1], "t-main");
  const labels = argv.flatMap((arg, i) => arg === "--label" ? [argv[i + 1]] : []);
  for (const label of [
    "herdr-chat.chat=child-test-1",
    "herdr-chat.role=subagent",
    "herdr-chat.provider=codex",
  ]) assert.ok(labels.includes(label), `missing hc label ${label}`);
  assert.ok(labels.includes("herdr-chat.session-label=Codex #1"));
  assert.equal(argv[argv.indexOf("--name") + 1], "child-test-1");
  assert.ok(argv.includes("--provider") && argv[argv.indexOf("--provider") + 1] === "codex");
});

test("native provider aliases and configured commands both contribute installed providers", async () => {
  const runtime = loadRuntime({
    config: config({ pi: "pi-from-config", codex: "codex-from-config" }),
    agents: [{ key: "claude-code", installed: true }, { key: "codex", installed: false }],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  assert.deepEqual(await adapter.installedProviders(), ["pi", "claude"]);
});

test("the first delegated provider list waits for Registry and honors id, app, command, and installed fallbacks", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-delegated-providers-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providersFile = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(providersFile), { recursive: true });
  await writeFile(providersFile, JSON.stringify({ providers: [
    { id: "codex", command: process.execPath, commandEnv: null },
    { id: "agy", command: process.execPath, commandEnv: null },
    { id: "myflicker", command: "missing-myflicker", commandEnv: null },
    { id: "custom-acp", label: "Custom ACP", command: "/opt/custom-bin/acme-agent", commandEnv: null, transport: "acp", acpArgs: ["--stdio"], herdrApp: "acme-app" },
    { id: "registry-installed", label: "Registry Installed", command: process.execPath, commandEnv: null, transport: "acp", acpArgs: ["--stdio"] },
  ] }));
  const registryRecords = providerStatuses({ appHome });
  let releaseRegistry;
  const registryGate = new Promise((resolve) => { releaseRegistry = resolve; });
  let signalRegistryStart;
  const registryStarted = new Promise((resolve) => { signalRegistryStart = resolve; });
  const runtime = loadRuntime({
    appHome,
    config: config({ pi: "pi-from-config" }),
    registryRecords,
    registryGate,
    onRegistryStart: signalRegistryStart,
    agents: async () => [
      { key: "claude-code", installed: true },
      { key: "codex", installed: false },
      { key: "antigravity", installed: false },
      { key: "myflicker", installed: true },
      { key: "acme-agent", installed: true },
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });
  const pending = adapter.installedProviders();

  await registryStarted;
  assert.equal(runtime.knownAgentsCalls(), 0, "knownAgents mapping must wait for the cold Registry load");
  releaseRegistry();

  assert.deepEqual(await pending, ["pi", "claude", "myflicker", "custom-acp", "registry-installed"]);
  assert.deepEqual(runtime.registryCalls, [{
    command: "/opt/node",
    args: [`${appHome}/data/quartz/providers/registry.mjs`, "providers", "--app-home", appHome],
  }]);
});

test("delegationAdapter reads a dynamic cwd when the delegated host starts", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  let cwd = "/work/old-tree";
  let reads = 0;
  const adapter = runtime.delegationAdapter({
    cx: fakeCx(runtime.clock),
    cwd: () => { reads++; return cwd; },
    parentTerminal: "t-main",
  });
  cwd = "/work/current-tree";
  await adapter.startHost({ id: "dynamic-cwd", provider: "codex", label: "Codex #1", onUpdate() {} });

  const args = runtime.started[0];
  const cwdArgs = args.flatMap((arg, i) => arg === "--cwd" ? [args[i + 1]] : []);
  assert.deepEqual(cwdArgs, ["/work/current-tree", "/work/current-tree"]);
  assert.equal(reads, 1, "the cwd callback is sampled once at host startup");
});

test("a restored delegated host attaches --session and reports the agent's native session file", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const host = await adapter.startHost({
    id: "chat-restored", provider: "codex", label: "codex #1",
    sessionFile: "/native/sess-1.jsonl",
    onUpdate: (update, runId) => updates.push([runId, update]),
  });

  const argv = runtime.started[0];
  assert.equal(argv[argv.indexOf("--session") + 1], "/native/sess-1.jsonl",
    "a restored session resumes its own native conversation, like the primary Chat's host");

  runtime.link.patch(1, { sessionFile: "/native/sess-2.jsonl" }, []);
  await until(() => updates.some(([runId, update]) => runId === null && update.sessionFile === "/native/sess-2.jsonl"),
    "the host's native session file to reach the controller");
  host.close();
});

test("Connection applies a host patch before its res and reports the live tool as progress", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Inspect this" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");

  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "tool-1", kind: "tool", title: "Read src/main.js", status: "running" }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "started" } },
  ]);

  assert.deepEqual(await sending, { disposition: "started" });
  assert.deepEqual(updates.at(-1), { status: "running", progress: "Read src/main.js" }, "provider output accepts the prompt before the send acknowledgement is observed");
  host.close();

  const startedUpdates = [];
  const startedRuntime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host: startedHost } = await startDelegatedHost(startedRuntime, { onUpdate: (update) => startedUpdates.push(update) });
  const startedSend = startedHost.send({ text: "Start without provider output" });
  await until(() => request(startedRuntime.link, "send"), "the send request without provider output");
  const startedReq = request(startedRuntime.link, "send");
  startedRuntime.link.respond(startedReq.id, { disposition: "started" });
  assert.deepEqual(await startedSend, { disposition: "started" });
  assert.deepEqual(startedUpdates, [{ status: "running", progress: "Working" }], "a started acknowledgement reports running exactly once even without a provider patch");
  startedHost.close();
});

test("a pending prompt is rejected when its optimistic user row is removed", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Do not lose this prompt" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-1", kind: "user", text: "Do not lose this prompt", source: "composer", ts: 10 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await until(() => runtime.link.sent.some((record) => record.op === "send"), "the prompt request to be processed");
  let settled = false;
  sending.finally(() => { settled = true; }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "pending is not accepted merely because the optimistic user row exists");

  runtime.link.patch(2, { phase: "idle" }, [], [user.id]);
  const outcome = await settleWithin(sending, "a removed pending prompt");
  assert.equal(outcome.state, "rejected", "removing the optimistic user row rejects the pending send");
  host.close();
});

test("a prompt removed before the pending reply still rejects send", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Withdraw this before ACK" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-withdrawn-early", kind: "user", text: "Withdraw this before ACK", source: "composer", ts: 14 };

  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user], remove: [user.id] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const outcome = await settleWithin(sending, "a prompt withdrawn before its pending reply");
  assert.equal(outcome.state, "rejected");
  host.close();
});

test("a rejected send ACK cannot become an accepted run after an optimistic working patch", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "This send was not taken" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-not-taken", kind: "user", text: "This send was not taken", source: "composer", ts: 15 };

  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: false, error: "send was not taken" },
  ]);
  const outcome = await settleWithin(sending, "a send with a negative host acknowledgement");
  assert.equal(outcome.state, "rejected", "a negative send response remains a send failure even after optimistic activity");
  assert.equal(updates.some((update) => update.status === "failed"), false, "the adapter must leave send failure classification to the caller");
  host.close();
});

test("an early provider echo and working phase do not accept a pending send", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run the task" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-2", kind: "user", text: "Run the task", source: "composer", ts: 11 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
    // Antigravity emits its user echo and run_started before it writes session/prompt.
    { t: "patch", seq: 2, state: {}, upsert: [{ ...user, ts: 12 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const outcome = await observeWithin(sending, 20);
  assert.equal(outcome.state, "pending", "optimistic user state, the provider echo, and working phase are not acceptance evidence");
  assert.equal(updates.some((update) => update.status === "running"), false);
  host.close();
});

test("a pending send settles on provider output while the run remains active", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run the task" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-3", kind: "user", text: "Run the task", source: "composer", ts: 11 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);

  let settled = false;
  sending.finally(() => { settled = true; }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "the pending ACK and optimistic state do not settle the send");

  runtime.link.patch(2, { phase: "working" }, [
    { id: "assistant-1", kind: "assistant", text: "Searching the repository", streaming: true },
  ]);
  const outcome = await settleWithin(sending, "provider output while its turn is running");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  assert.equal(updates.some((update) => update.status === "running"), true);

  runtime.link.patch(3, { phase: "working" }, [
    { id: "tool-2", kind: "tool", title: "Search repository", status: "running" },
  ]);
  await until(() => updates.some((update) => update.progress === "Search repository"), "tool progress after send settled");
  runtime.link.patch(4, { phase: "idle" }, [
    { id: "assistant-1", kind: "assistant", text: "Finished", streaming: false },
  ]);
  await until(() => updates.some((update) => update.status === "completed"), "the separate turn completion update");
  assert.deepEqual(updates.at(-1), { status: "completed", result: "Finished" });
  host.close();
});

test("a pending send rejects when the host exits or errors before accepting it", async () => {
  for (const terminal of [
    { name: "exit", state: { phase: "exited" }, expected: /exited before accepting/ },
    { name: "error", state: { phase: "error", error: "provider startup failed" }, expected: /provider startup failed/ },
  ]) {
    const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
    const { host } = await startDelegatedHost(runtime);
    const sending = host.send({ text: `Fail before acceptance: ${terminal.name}` });
    await until(() => request(runtime.link, "send"), "the send request");
    const sendReq = request(runtime.link, "send");
    runtime.link.push([
      { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: `user-${terminal.name}`, kind: "user", text: `Fail before acceptance: ${terminal.name}`, source: "composer", ts: 20 }] },
      { t: "patch", seq: 2, state: terminal.state },
      { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
    ]);
    const outcome = await settleWithin(sending, `${terminal.name} before acceptance`);
    assert.equal(outcome.state, "rejected", `${terminal.name} before acceptance rejects`);
    assert.match(outcome.error.message, terminal.expected);
    host.close();
  }
});

test("an error-only assistant item does not falsely accept a pending send", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Reject without accepting" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-error-only", kind: "user", text: "Reject without accepting", source: "composer", ts: 21 }] },
    { t: "patch", seq: 2, state: { phase: "error", error: "host failed" }, upsert: [{ id: "assistant-error-only", kind: "assistant", text: "", streaming: false, stopReason: "error", error: "provider failed" }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const outcome = await settleWithin(sending, "an error-only assistant item");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /provider failed/, "the assistant item's non-empty error is the most specific failure");
  host.close();
});

test("provider output before a pending ACK settles the send when the ACK arrives", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Output before pending ACK" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-before-ack", kind: "user", text: "Output before pending ACK", source: "composer", ts: 23 }] },
    { t: "patch", seq: 2, state: { phase: "working" }, upsert: [{ id: "assistant-before-ack", kind: "assistant", text: "Accepted", streaming: true }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);

  const outcome = await settleWithin(sending, "provider output before the pending ACK");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  host.close();
});

test("a pending send rejects on bye before provider acceptance", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Bye before acceptance" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-bye", kind: "user", text: "Bye before acceptance", source: "composer", ts: 24 }] },
    { t: "bye", reason: "host shutdown" },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);

  const outcome = await settleWithin(sending, "bye before acceptance");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /exited before accepting/);
  host.close();
});

test("a pending send rejects when the connection drops before provider output", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Disconnect before acceptance" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-disconnect", kind: "user", text: "Disconnect before acceptance", source: "composer", ts: 25 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  runtime.link.close();

  const outcome = await settleWithin(sending, "connection loss before acceptance");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /before accepting/);
  host.close();
});

test("the real delegation controller settles dispatch on adapter acceptance and closes the socket", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const dispatch = controller.dispatch({ provider: "codex", text: "Delegate to the real adapter" });
  await until(() => request(runtime.link, "send"), "the controller's send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-controller", kind: "user", text: "Delegate to the real adapter", source: "composer", ts: 26 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const beforeOutput = await observeWithin(dispatch, 20);
  assert.equal(beforeOutput.state, "pending", "the controller does not publish a run as active from optimistic working state");

  runtime.link.patch(2, { phase: "working" }, [{ id: "assistant-controller", kind: "assistant", text: "Working", streaming: true }]);
  const run = await settleWithin(dispatch, "controller dispatch on provider output");
  assert.equal(run.state, "fulfilled");
  assert.equal(run.value.status, "running");
  assert.equal(runtime.link.closed, false, "the accepted run keeps its event channel while active");

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
  assert.equal(runtime.link.closed, true, "closing the controller gracefully ends the delegated host client");
});

test("a provider assistant error overrides a generic host error after acceptance", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run and fail with detail" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-fail-detail", kind: "user", text: "Run and fail with detail", source: "composer", ts: 22 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "working" }, [{ id: "assistant-fail-detail", kind: "assistant", text: "Started", streaming: true }]);
  const outcome = await settleWithin(sending, "provider acceptance before its failure");
  assert.equal(outcome.state, "fulfilled");

  runtime.link.patch(3, { phase: "error", error: "generic host failure" }, [
    { id: "assistant-fail-detail", kind: "assistant", text: "Started", streaming: false, stopReason: "error", error: "specific provider failure" },
  ]);
  await until(() => updates.some((update) => update.status === "failed"), "the assistant error update");
  assert.deepEqual(updates.at(-1), { status: "failed", error: "specific provider failure" });
  host.close();
});

test("provider output in a snapshot settles a pending send without another patch", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Snapshot has provider output" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
    { t: "snapshot", seq: 2, state: { phase: "working" }, items: [
      { id: "user-snapshot", kind: "user", text: "Snapshot has provider output", source: "composer", ts: 27 },
      { id: "thinking-snapshot", kind: "thinking", text: "Inspecting the request", streaming: true },
    ] },
  ]);

  const outcome = await settleWithin(sending, "provider output carried by a snapshot");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  host.close();
});

test("an error notice followed by idle rejects a pending send without accepting it", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "No output after the rejection" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-notice-fail", kind: "user", text: "No output after the rejection", source: "composer", ts: 28 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "idle" }, [{ id: "notice-rejection", kind: "notice", level: "error", text: "provider refused the prompt" }]);

  const outcome = await settleWithin(sending, "an error notice and idle state before acceptance");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /provider refused the prompt/);
  host.close();
});

test("images are attached through Connection before their returned paths are sent", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  let attachReq;
  runtime.link.onSend = (record) => {
    if (record.t === "req" && record.op === "attach_image") attachReq = record;
  };
  const sending = host.send({ text: "What is in this?", images: ["/tmp/screenshot.png"] });
  await until(() => request(runtime.link, "attach_image"), "the image attach request");
  runtime.link.patch(1, { phase: "working" }, [
    { id: "tool-during-attach", kind: "tool", title: "Prior tool", status: "running" },
  ]);
  const beforeSend = await observeWithin(sending, 20);
  assert.equal(beforeSend.state, "pending", "provider output while attaching an image cannot accept a send that has not been emitted");
  assert.equal(updates.some((update) => update.status === "running"), false);

  runtime.link.respond(attachReq.id, { path: "/app/data/attached/screenshot.png" });
  await until(() => request(runtime.link, "send"), "the send request after image attach");
  const sendReq = request(runtime.link, "send");
  assert.deepEqual(runtime.link.sent.find((record) => record.op === "attach_image"), {
    t: "req", id: "m1", op: "attach_image", path: "/tmp/screenshot.png",
  });
  assert.deepEqual(sendReq.images, ["/app/data/attached/screenshot.png"]);
  runtime.link.push([
    { t: "patch", seq: 2, state: { phase: "working" }, upsert: [
      { id: "tool-during-attach", kind: "tool", title: "Prior tool updated", status: "running" },
    ] },
    { t: "patch", seq: 3, state: { phase: "working" }, upsert: [
      { id: "tool-after-send", kind: "tool", title: "Inspect attached image", status: "running" },
    ] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "started" } },
  ]);
  assert.deepEqual(await sending, { disposition: "started" });
  assert.deepEqual(updates, [{ status: "running", progress: "Inspect attached image" }], "only fresh post-send output becomes progress, with no duplicate running update");
  host.close();
});

test("removing an image-only optimistic prompt rejects its pending send", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  runtime.link.onSend = (record) => {
    if (record.t === "req" && record.op === "attach_image") runtime.link.respond(record.id, { path: "/app/data/attached/only-image.png" });
    if (record.t === "req" && record.op === "detach_image") runtime.link.respond(record.id, {});
  };
  const sending = host.send({ text: "", images: ["/tmp/only-image.png"] });
  await until(() => request(runtime.link, "send"), "the image-only send request");
  const sendReq = request(runtime.link, "send");
  assert.deepEqual({ text: sendReq.text, images: sendReq.images }, { text: "", images: ["/app/data/attached/only-image.png"] });
  const user = {
    id: "user-image-only", kind: "user", text: "", source: "composer", ts: 13,
    imagePaths: ["/app/data/attached/only-image.png"], images: 1,
  };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "idle" }, [], [user.id]);
  const outcome = await settleWithin(sending, "a removed image-only pending prompt");
  assert.equal(outcome.state, "rejected");
  assert.equal(request(runtime.link, "detach_image")?.path, "/app/data/attached/only-image.png");
  host.close();
});

test("stopping a pending delegated run sends abort and releases its pending send after the abort ack", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Stop me" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [{ id: "user-stop", kind: "user", text: "Stop me", source: "composer", ts: 12 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = host.stop();
  await until(() => request(runtime.link, "abort"), "the abort request");
  const abortReq = request(runtime.link, "abort");
  assert.equal(abortReq.op, "abort");
  runtime.link.respond(abortReq.id, { aborted: true });
  assert.deepEqual(await stopping, { aborted: true });
  assert.deepEqual(await sending, { disposition: "pending" });
  host.close();
});

test("a rejected abort can be retried without losing the delegated run", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Keep running after abort is refused" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [{ id: "user-retry-stop", kind: "user", text: "Keep running after abort is refused", source: "composer", ts: 16 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await new Promise((resolve) => setImmediate(resolve));

  const firstStop = host.stop();
  await until(() => request(runtime.link, "abort", 0), "the first abort request");
  const firstAbort = request(runtime.link, "abort", 0);
  runtime.link.push([{ t: "res", id: firstAbort.id, ok: false, error: "abort refused" }]);
  await assert.rejects(firstStop, /abort refused/);

  runtime.link.patch(2, { phase: "working" }, [
    { id: "tool-after-abort", kind: "tool", title: "Continue working", status: "running" },
  ]);
  runtime.link.patch(3, { phase: "idle" }, [
    { id: "answer-after-abort", kind: "assistant", text: "Completed after the refused abort", streaming: false },
  ]);
  const outcome = await settleWithin(sending, "the run after an abort refusal");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(updates.at(-1), { status: "completed", result: "Completed after the refused abort" });

  const secondStop = host.stop();
  await until(() => request(runtime.link, "abort", 1), "the retry abort request");
  const secondAbort = request(runtime.link, "abort", 1);
  runtime.link.respond(secondAbort.id, { aborted: true });
  assert.deepEqual(await secondStop, { aborted: true });
  assert.equal(runtime.link.sent.filter((record) => record.t === "req" && record.op === "abort").length, 2);
  host.close();
});

test("a queued follow-up ignores the previous run's output until its own turn starts", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending1 = host.send({ runId: "run-1", text: "first" });
  await until(() => request(runtime.link, "send", 0), "the first send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "u1", kind: "user", text: "first", source: "composer", ts: 1 },
      { id: "a1", kind: "assistant", text: "first answer", streaming: true, ts: 2 },
    ] },
  ]);
  assert.deepEqual(await sending1, { disposition: "started" });

  const sending2 = host.send({ runId: "run-2", text: "follow up", mode: "followUp" });
  await until(() => request(runtime.link, "send", 1), "the queued follow-up send");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "queued" });
  assert.deepEqual(await sending2, { disposition: "queued" });

  runtime.link.patch(2, { phase: "working" }, [
    { id: "a1", kind: "assistant", text: "first answer", streaming: false, ts: 3 },
  ]);
  runtime.link.patch(3, { phase: "idle" }, []);
  await until(() => updates.some(([id, update]) => id === "run-1" && (update.status === "completed" || update.status === "failed")), "run 1 to finish");

  const beforeOwnTurn = updates.filter(([id]) => id === "run-2");
  assert.equal(beforeOwnTurn.some(([, update]) => update.status === "running"), false,
    "the previous run's output must not start a queued follow-up");
  assert.equal(beforeOwnTurn.some(([, update]) => update.status === "completed"), false,
    "the previous run's turn must not complete a queued follow-up");

  runtime.link.patch(4, { phase: "working" }, [
    { id: "u2", kind: "user", text: "follow up", source: "composer", ts: 4 },
    { id: "a2", kind: "assistant", text: "follow up answer", streaming: true, ts: 5 },
  ]);
  runtime.link.patch(5, { phase: "idle" }, [
    { id: "a2", kind: "assistant", text: "follow up answer", streaming: false, ts: 6 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-2" && update.status === "completed"), "run 2 to finish on its own turn");
  const finished = updates.find(([id, update]) => id === "run-2" && update.status === "completed");
  assert.match(String(finished[1].result), /follow up answer/);
  host.close();
});

test("a warm session's later run never steals the previous run's assistant result", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending1 = host.send({ runId: "run-1", text: "answer me" });
  await until(() => request(runtime.link, "send", 0), "the first send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "u1", kind: "user", text: "answer me", source: "composer", ts: 1 },
      { id: "a1", kind: "assistant", text: "first answer", streaming: true, ts: 2 },
    ] },
  ]);
  assert.deepEqual(await sending1, { disposition: "started" });
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "a1", kind: "assistant", text: "first answer", streaming: false, ts: 3 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-1" && update.status === "completed"), "run 1 to finish");

  const sending2 = host.send({ runId: "run-2", text: "just a tool, no answer" });
  await until(() => request(runtime.link, "send", 1), "the second send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 1).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 3, state: { phase: "working" }, upsert: [
      { id: "u2", kind: "user", text: "just a tool, no answer", source: "composer", ts: 4 },
      { id: "tool-2", kind: "tool", title: "Read src/main.js", status: "running", ts: 5 },
    ] },
  ]);
  assert.deepEqual(await sending2, { disposition: "started" });
  runtime.link.patch(4, { phase: "idle" }, [
    { id: "tool-2", kind: "tool", title: "Read src/main.js", status: "completed", ts: 6 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-2" && update.status === "completed"), "run 2 to finish");

  const finished = updates.find(([id, update]) => id === "run-2" && update.status === "completed");
  assert.equal(finished[1].result, null, "a tool-only turn must not carry the previous turn's assistant answer");
  host.close();
});

// One accepted Delegation Run over the real adapter: the prompt is echoed by the
// host, then provider output accepts it. `seq` starts the patch sequence.
async function acceptDelegatedRun(controller, runtime, payload, seq = 1) {
  const sends = () => runtime.link.sent.filter((record) => record.t === "req" && record.op === "send");
  const before = sends().length;
  const dispatch = controller.dispatch(payload);
  await until(() => sends().length > before, "the delegated send request");
  runtime.link.push([
    { t: "patch", seq, state: { phase: "working" }, upsert: [{ id: `user-${seq}`, kind: "user", text: payload.text, source: "composer", ts: 20 + seq }] },
    { t: "res", id: sends()[before].id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(seq + 1, { phase: "working" }, [{ id: `assistant-${seq}`, kind: "assistant", text: "Working", streaming: true }]);
  const outcome = await settleWithin(dispatch, "the accepted delegated run");
  assert.equal(outcome.state, "fulfilled", "the delegated host accepted the prompt");
  return outcome.value;
}

test("a delegated permission request blocks its card and its approval travels over the delegated socket", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const run = await acceptDelegatedRun(controller, runtime, { provider: "codex", text: "Find the parser" });

  runtime.link.patch(3, {
    dialog: {
      id: "dlg-1",
      method: "permission",
      title: "Run this command?",
      message: "rg -n parser src",
      choices: [
        { id: "allow", kind: "allow", label: "Allow once" },
        { id: "deny", kind: "deny", label: "Deny" },
      ],
    },
    dialogsPending: 1,
  });
  await until(() => controller.runs[0].dialog, "the permission dialog to reach the card");
  assert.deepEqual(controller.runs[0].dialog.choices.map((choice) => [choice.id, choice.kind, choice.label]), [
    ["allow", "allow", "Allow once"],
    ["deny", "deny", "Deny"],
  ], "the card renders the choices its delegated host actually offered");
  assert.deepEqual(controller.sessionState(run.sessionId).dialog, controller.runs[0].dialog);

  const answering = controller.answer(run.sessionId, { choice: "allow" });
  await until(() => request(runtime.link, "dialog_answer"), "the approval to reach the host");
  const answerReq = request(runtime.link, "dialog_answer");
  assert.deepEqual({ dialog: answerReq.dialog, choice: answerReq.choice, message: answerReq.message }, {
    dialog: "dlg-1", choice: "allow", message: undefined,
  }, "the inline Allow answers the host's own dialog id over its own socket");
  runtime.link.respond(answerReq.id);
  assert.equal(await answering, true);

  runtime.link.patch(4, { dialog: null, dialogsPending: 0 });
  await until(() => controller.runs[0].dialog === null, "the answered dialog to clear");
  assert.equal(controller.sessionState(run.sessionId).dialog, null, "the host cleared its dialog, and so does the card");

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("the Peek dialog attaches to the very host the next Delegation Run is sent through", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const first = await acceptDelegatedRun(controller, runtime, { provider: "codex", text: "First" });
  const peek = await controller.peek(first.sessionId);

  // Herdr's Peek dialog is the chat view of this Delegated Session (its chat id)
  // attached to this terminal: one host, so its footer controls — model,
  // thinking level, permission mode — tune what later Delegation Runs get.
  assert.deepEqual(peek, { chat: first.sessionId, provider: "codex", terminal: "t-parent child" });
  const argv = runtime.started[0];
  assert.equal(argv[argv.indexOf("--name") + 1], peek.chat,
    "the host the Peek dialog attaches to is the session's own chat, not a new one");

  const second = await acceptDelegatedRun(controller, runtime, { sessionId: first.sessionId, text: "Second" }, 3);
  assert.equal(runtime.started.length, 1, "the later Delegation Run reuses the host the Peek dialog attaches to");
  assert.equal(second.terminal, peek.terminal);
  assert.equal((await controller.peek(first.sessionId)).terminal, peek.terminal);
  assert.equal(runtime.link.sent.filter((record) => record.t === "req" && record.op === "send").length, 2,
    "both runs travel over that one delegated host's socket");

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("a delegated host that says bye while blocked leaves its card nothing to answer", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const run = await acceptDelegatedRun(controller, runtime, { provider: "codex", text: "Ask me then die" });

  runtime.link.patch(3, {
    dialog: {
      id: "dlg-1",
      method: "permission",
      title: "Run this command?",
      choices: [
        { id: "allow", kind: "allow", label: "Allow once" },
        { id: "deny", kind: "deny", label: "Deny" },
      ],
    },
    dialogsPending: 1,
  });
  await until(() => run.dialog, "the permission dialog to reach the card");

  runtime.link.push([{ t: "bye", reason: "host shutdown" }]);
  await until(() => run.status === "stopped", "the run to record the host's exit");

  assert.equal(run.dialog, null, "a stopped card must not keep asking for an approval nobody can take");
  assert.equal(run.waiting, null);
  assert.equal(controller.sessionState(run.sessionId).dialog, null);
  assert.equal(controller.sessionState(run.sessionId).waiting, null);
  await assert.rejects(controller.answer(run.sessionId, { choice: "allow" }), /not waiting for approval/);

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

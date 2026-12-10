import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { providerStatuses } from "../runtime/providers/registry.mjs";

const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

const [connectionSource, storeSource, utilSource] = await Promise.all([
  readFile(new URL("../mods/chat/connection.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/store.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/util.js", import.meta.url), "utf8"),
]);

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

async function startDelegatedHost(runtime, { id = "chat-0123456789", provider = "codex", parentTerminal = "t-main", onUpdate = () => {} } = {}) {
  await runtime.providerRegistryReady();
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal });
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

async function settleWithin(promise, description, ms = 100) {
  let timer;
  const outcome = await Promise.race([
    promise.then((value) => ({ state: "fulfilled", value }), (error) => ({ state: "rejected", error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ state: "pending" }), ms); }),
  ]);
  clearTimeout(timer);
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
  assert.deepEqual(updates.at(-1), { progress: "Read src/main.js" }, "the patch is applied before the send acknowledgement is observed");
  host.close();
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

test("pending sends keep watching through completion and report tool progress before resolving", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run the task" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-2", kind: "user", text: "Run the task", source: "composer", ts: 11 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "working" }, [
    { id: "tool-2", kind: "tool", title: "Search repository", status: "running" },
  ]);
  await until(() => updates.some((update) => update.progress === "Search repository"), "tool progress");

  let settled = false;
  sending.finally(() => { settled = true; }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "the send remains monitored until this run reaches a terminal phase");

  runtime.link.patch(3, { phase: "idle" }, [
    { id: "answer-1", kind: "assistant", text: "Finished", streaming: false },
  ]);
  const outcome = await settleWithin(sending, "a completed pending prompt");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  assert.deepEqual(updates.at(-1), { status: "completed", result: "Finished" });
  host.close();
});

test("images are attached through Connection before their returned paths are sent", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  runtime.link.onSend = (record) => {
    if (record.t === "req" && record.op === "attach_image") runtime.link.respond(record.id, { path: "/app/data/attached/screenshot.png" });
  };
  const sending = host.send({ text: "What is in this?", images: ["/tmp/screenshot.png"] });
  await until(() => request(runtime.link, "send"), "the send request after image attach");
  const sendReq = request(runtime.link, "send");
  assert.deepEqual(runtime.link.sent.find((record) => record.op === "attach_image"), {
    t: "req", id: "m1", op: "attach_image", path: "/tmp/screenshot.png",
  });
  assert.deepEqual(sendReq.images, ["/app/data/attached/screenshot.png"]);
  runtime.link.respond(sendReq.id, { disposition: "started" });
  assert.deepEqual(await sending, { disposition: "started" });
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

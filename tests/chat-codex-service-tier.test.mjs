import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");

function classFrom(sourceText, marker, expression, context) {
  const start = sourceText.indexOf(marker);
  const end = sourceText.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, `the Host bundle should contain ${marker}`);
  return vm.runInNewContext(`${sourceText.slice(start, end + 3)}\n${expression};`, context);
}

const commandsStart = source.indexOf("var B = (name, description, handler, args2) =>");
const commandsEnd = source.indexOf("// host/skill.ts", commandsStart);
const { builtins, mergeCommands, ALL_BUILTIN_NAMES } = vm.runInNewContext(`${source.slice(commandsStart, commandsEnd)}\n({ builtins, mergeCommands, ALL_BUILTIN_NAMES });`);
const Chat = classFrom(source, "var Chat = class {", "Chat", { builtins, mergeCommands });

function chatHarness(adapter) {
  return {
    adapter,
    state: { capabilities: adapter.capabilities, serviceTier: null },
    agentCommands: [],
    set(patch) { Object.assign(this.state, patch); },
    menu() { return Chat.prototype.menu.call(this); },
  };
}

class TestRpcError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function adapterHarness({ models, threadResponse, updateUnavailable = false, deferModelList = false } = {}) {
  const events = [];
  const requests = [];
  let nextThreadResponse = threadResponse ?? {
    thread: { id: "thread-1", path: "/sessions/thread-1.jsonl" },
    model: "gpt-fast",
    modelProvider: "openai",
    serviceTier: null,
  };
  let nextTurnResponse = { turn: { id: "turn-1" } };
  const processes = [];
  class FakeCodexProcess {
    exited = false;
    constructor() {
      processes.push(this);
    }
    async request(method, params = {}) {
      requests.push({ method, params: JSON.parse(JSON.stringify(params)) });
      if (method === "initialize") return { userAgent: "codex/0.174.0" };
      if (method === "model/list") {
        if (deferModelList) return new Promise((resolve) => setTimeout(() => resolve({ data: models ?? [] }), 0));
        return { data: models ?? [] };
      }
      if (method === "thread/fork") {
        return { ...nextThreadResponse, serviceTier: Object.hasOwn(params, "serviceTier") ? params.serviceTier : nextThreadResponse.serviceTier ?? null };
      }
      if (method === "thread/start") {
        return { ...nextThreadResponse, serviceTier: Object.hasOwn(params, "serviceTier") ? params.serviceTier : nextThreadResponse.serviceTier ?? null };
      }
      if (method === "thread/resume") return nextThreadResponse;
      if (method === "thread/settings/update" && updateUnavailable) throw new TestRpcError("method not found", -32601);
      if (method === "turn/start") return nextTurnResponse;
      return {};
    }
    notify() {}
    async stop() { this.exited = true; }
    killNow() { this.exited = true; }
  }

  const CodexAdapter = classFrom(source, "var CodexAdapter = class {", "CodexAdapter", {
    CODEX_TOOLS: {},
    CODEX_PERMISSION_MODES: [],
    CodexMapper: class {
      usage = new Map();
      reset(thread) { this.thread = thread; }
    },
    CodexProcess: FakeCodexProcess,
    RpcError: TestRpcError,
    CLIENT_NAME: "test",
    CLIENT_VERSION: "1",
    MIN_VERSION: "0.0.0",
    THREAD_CONFIG: {},
    agentEnv: () => ({}),
    errText2: (error) => error?.message ?? String(error),
    num5: (value) => typeof value === "number" && Number.isFinite(value) ? value : undefined,
    policyLabel: () => "custom",
    presetOf: () => null,
    readImageFile: () => null,
    readPrompts: () => [],
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    str6: (value) => typeof value === "string" && value.trim() ? value.trim() : undefined,
    threadIdOf: (value) => typeof value === "string" ? value : null,
    versionAtLeast: () => true,
  });
  const adapter = new CodexAdapter({ command: "codex", args: [], cwd: "/repo" });
  adapter.host = { emit: (event) => events.push(event), log() {}, running: false, working: false };
  adapter.proc = new FakeCodexProcess();
  adapter.models = deferModelList ? [] : models ?? [];
  adapter.modelsLoaded = Promise.resolve();
  return {
    adapter,
    events,
    processes,
    requests,
    setNextThreadResponse(response) { nextThreadResponse = response; },
    setNextTurnResponse(response) { nextTurnResponse = response; },
    async start(session = null) {
      const result = await adapter.start(session, adapter.host);
      await adapter.modelsLoaded;
      return result;
    },
  };
}

const modelList = [
  {
    id: "gpt-fast",
    displayName: "GPT Fast",
    inputModalities: ["text", "image"],
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    defaultReasoningEffort: "medium",
    serviceTiers: [{ id: "fast", name: "Fast", description: "Prioritize response speed." }],
    defaultServiceTier: null,
  },
  {
    id: "gpt-flex",
    displayName: "GPT Flex",
    inputModalities: ["text"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }],
    defaultReasoningEffort: "low",
    serviceTiers: [{ id: "flex", name: "Flex", description: "Use the flexible tier." }],
    defaultServiceTier: "flex",
  },
  {
    id: "gpt-legacy",
    displayName: "GPT Legacy",
    inputModalities: ["text"],
    additionalSpeedTiers: ["fast"],
  },
  {
    id: "gpt-standard",
    displayName: "GPT Standard",
    inputModalities: ["text"],
  },
  {
    id: "gpt-empty-service-tiers",
    displayName: "GPT Empty Tiers",
    inputModalities: ["text"],
    serviceTiers: [],
    additionalSpeedTiers: ["fast", "fast", "default"],
  },
  {
    id: "gpt-modern-service-tiers",
    displayName: "GPT Modern Tiers",
    inputModalities: ["text"],
    serviceTiers: [{ id: "fast", name: "Priority Fast", description: "Modern tier metadata." }],
    additionalSpeedTiers: ["fast", "flex"],
  },
  {
    id: "gpt-default-tier-fallback",
    displayName: "GPT Default Tier Fallback",
    inputModalities: ["text"],
    serviceTiers: [],
    defaultServiceTier: "fast",
  },
  {
    id: "gpt-active-tier-fallback",
    displayName: "GPT Active Tier Fallback",
    inputModalities: ["text"],
    serviceTiers: [],
    defaultServiceTier: "flex",
  },
];

test("Codex startup publishes thread service tier and normalized model tier capabilities", async () => {
  const harness = adapterHarness({ models: modelList, deferModelList: true });
  await harness.start();

  assert.equal(harness.events.find((event) => event.type === "service_tier")?.serviceTier, null);
  const chat = chatHarness(harness.adapter);
  const publishCapabilities = (event) => Chat.prototype.onEvent.call(chat, event);
  const capabilitiesEvent = harness.events.filter((event) => event.type === "capabilities").at(-1);
  publishCapabilities(capabilitiesEvent);
  const capabilities = capabilitiesEvent?.capabilities;
  assert.deepEqual(JSON.parse(JSON.stringify(capabilities.serviceTiers)), [
    { id: "default", label: "Standard", description: "Use the standard service tier." },
    { id: "fast", label: "Fast", description: "Prioritize response speed." },
  ]);
  const fastCommand = chat.state.commands.find((command) => command.name === "fast");
  assert.equal(fastCommand?.source, "builtin");
  assert.equal(fastCommand?.handler, "client");
  assert.equal(fastCommand?.args, "[tier]");
  assert.equal(fastCommand?.description, "Choose the service tier (speed)");
  assert.equal(harness.adapter.tuiCommands().some((command) => command.name === "fast"), false);

  harness.adapter.settings.model = "gpt-legacy";
  harness.adapter.emitModel();
  const legacyCapabilities = harness.events.filter((event) => event.type === "capabilities").at(-1);
  publishCapabilities(legacyCapabilities);
  assert.deepEqual(JSON.parse(JSON.stringify(legacyCapabilities.capabilities.serviceTiers)), [
    { id: "default", label: "Standard", description: "Use the standard service tier." },
    { id: "fast", label: "Fast", description: "" },
  ]);
  assert.equal(chat.state.commands.some((command) => command.name === "fast"), true);

  harness.adapter.settings.model = "gpt-standard";
  harness.adapter.emitModel();
  const standardCapabilities = harness.events.filter((event) => event.type === "capabilities").at(-1);
  publishCapabilities(standardCapabilities);
  assert.equal(chat.state.commands.some((command) => command.name === "fast"), false);
  harness.adapter.stopWatchdog();
});

test("an empty modern service tier list falls back to deduplicated legacy speed tiers", () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, events } = harness;
  const publishedTiers = () => events.filter((event) => event.type === "capabilities").at(-1)?.capabilities.serviceTiers;

  adapter.settings.model = "gpt-empty-service-tiers";
  adapter.emitModel();
  assert.deepEqual(JSON.parse(JSON.stringify(publishedTiers())), [
    { id: "default", label: "Standard", description: "Use the standard service tier." },
    { id: "fast", label: "Fast", description: "" },
  ]);
});

test("modern tier metadata wins duplicate legacy entries while unique legacy tiers are appended", () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, events } = harness;
  adapter.settings.model = "gpt-modern-service-tiers";
  adapter.emitModel();
  const publishedTiers = events.filter((event) => event.type === "capabilities").at(-1)?.capabilities.serviceTiers;
  assert.deepEqual(JSON.parse(JSON.stringify(publishedTiers)), [
    { id: "default", label: "Standard", description: "Use the standard service tier." },
    { id: "fast", label: "Priority Fast", description: "Modern tier metadata." },
    { id: "flex", label: "Flex", description: "" },
  ]);
});

test("defaultServiceTier is included with a title-cased fallback label when model tiers are incomplete", () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, events } = harness;
  adapter.settings.model = "gpt-default-tier-fallback";
  adapter.emitModel();
  const defaultTiers = events.filter((event) => event.type === "capabilities").at(-1)?.capabilities.serviceTiers;
  assert.equal(defaultTiers.filter((tier) => tier.id === "fast").length, 1);
  assert.equal(defaultTiers.find((tier) => tier.id === "fast")?.label, "Fast");
});

test("the active service tier is included with a fallback label when model tiers are incomplete", () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, events } = harness;
  adapter.settings.model = "gpt-active-tier-fallback";
  adapter.settings.serviceTier = "fast";
  adapter.emitModel();
  const incompleteTiers = events.filter((event) => event.type === "capabilities").at(-1)?.capabilities.serviceTiers;
  assert.equal(incompleteTiers.filter((tier) => tier.id === "fast").length, 1);
  assert.equal(incompleteTiers.find((tier) => tier.id === "fast")?.label, "Fast");
  assert.equal(incompleteTiers.find((tier) => tier.id === "flex")?.label, "Flex");
});

test("Fast is a generic builtin for any agent with multiple service tiers and is reserved from agent commands", () => {
  const capabilities = {
    thinkingLevels: [],
    serviceTiers: [
      { id: "default", label: "Standard", description: "Standard" },
      { id: "fast", label: "Fast", description: "Fast" },
    ],
    tui: false,
    compact: false,
    rename: false,
    fork: false,
  };
  const commands = builtins({ name: "Generic Agent", capabilities, tuiCommands: [], utility: () => null, tuiInput: () => null });
  const fast = commands.find((command) => command.name === "fast");

  assert.equal(fast?.source, "builtin");
  assert.equal(fast?.handler, "client");
  assert.equal(fast?.args, "[tier]");
  assert.equal(fast?.description, "Choose the service tier (speed)");
  assert.equal(commands.filter((command) => command.name === "fast").length, 1);
  assert.equal(ALL_BUILTIN_NAMES.has("fast"), true);
  assert.equal(mergeCommands([], [{ name: "fast", description: "agent command" }]).some((command) => command.name === "fast"), false);

  const standardOnly = builtins({
    name: "Generic Agent",
    capabilities: { ...capabilities, serviceTiers: [capabilities.serviceTiers[0]] },
    tuiCommands: [{ name: "fast" }],
    utility: () => null,
    tuiInput: () => null,
  });
  assert.equal(standardOnly.some((command) => command.name === "fast"), false);
});

async function forkAt(serviceTier) {
  const forkHarness = adapterHarness({ models: modelList });
  forkHarness.adapter.thread = "thread-source";
  forkHarness.adapter.fresh = false;
  forkHarness.adapter.settings.model = "gpt-fast";
  forkHarness.adapter.settings.effort = "medium";
  forkHarness.adapter.settings.serviceTier = serviceTier;
  forkHarness.adapter.promptTurns = async () => [{ id: "turn-before", text: "before" }, { id: "turn-target", text: "target" }];
  forkHarness.setNextThreadResponse({ thread: { id: "thread-fork" }, model: "gpt-fast", reasoningEffort: "medium" });
  await forkHarness.adapter.fork("turn-target");
  return forkHarness;
}

async function forkFirstPromptAt(serviceTier, model = "gpt-fast") {
  const forkHarness = adapterHarness({ models: modelList });
  forkHarness.adapter.thread = "thread-source";
  forkHarness.adapter.fresh = false;
  forkHarness.adapter.settings.model = model;
  forkHarness.adapter.settings.effort = "medium";
  forkHarness.adapter.settings.serviceTier = serviceTier;
  forkHarness.adapter.promptTurns = async () => [{ id: "turn-target", text: "first" }];
  forkHarness.setNextThreadResponse({ thread: { id: "thread-first-fork" }, model: "gpt-fast", reasoningEffort: "medium" });
  await forkHarness.adapter.fork("turn-target");
  return forkHarness;
}

test("fork request carries the active fast tier and the fork reply reflects that request", async () => {
  const forkHarness = await forkAt("fast");
  const request = forkHarness.requests.findLast((call) => call.method === "thread/fork");
  assert.ok(request, "fork should send a thread/fork request");
  assert.equal(request.params.lastTurnId, "turn-before");
  assert.equal(Object.hasOwn(request.params, "serviceTier"), true);
  assert.equal(request.params.serviceTier, "fast");
  assert.equal(forkHarness.events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, "fast");
});

test("fork request carries explicit null for the standard tier and the fork reply reflects it", async () => {
  const forkHarness = await forkAt(null);
  const request = forkHarness.requests.findLast((call) => call.method === "thread/fork");
  assert.ok(request, "fork should send a thread/fork request");
  assert.equal(request.params.lastTurnId, "turn-before");
  assert.equal(Object.hasOwn(request.params, "serviceTier"), true);
  assert.equal(request.params.serviceTier, null);
  assert.equal(forkHarness.events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, null);
});

test("forking the first prompt starts a thread with the active fast tier", async () => {
  const forkHarness = await forkFirstPromptAt("fast");
  const request = forkHarness.requests.findLast((call) => call.method === "thread/start");
  assert.ok(request, "forking the first prompt should start a new thread");
  assert.equal(request.params.model, "gpt-fast");
  assert.equal(Object.hasOwn(request.params, "serviceTier"), true);
  assert.equal(request.params.serviceTier, "fast");
  assert.equal(forkHarness.events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, "fast");
});

test("forking the first prompt omits a model when the source has none but carries its tier", async () => {
  const forkHarness = await forkFirstPromptAt("fast", null);
  const request = forkHarness.requests.findLast((call) => call.method === "thread/start");
  assert.ok(request, "forking the first prompt should start a new thread");
  assert.equal(Object.hasOwn(request.params, "model"), false);
  assert.equal(Object.hasOwn(request.params, "serviceTier"), true);
  assert.equal(request.params.serviceTier, "fast");
});

test("forking the first prompt sends explicit null for the standard tier", async () => {
  const forkHarness = await forkFirstPromptAt(null);
  const request = forkHarness.requests.findLast((call) => call.method === "thread/start");
  assert.ok(request, "forking the first prompt should start a new thread");
  assert.equal(Object.hasOwn(request.params, "serviceTier"), true);
  assert.equal(request.params.serviceTier, null);
  assert.equal(forkHarness.events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, null);
});

test("ordinary new sessions do not inherit model or service tier start overrides", async () => {
  const harness = adapterHarness({ models: modelList });
  harness.adapter.settings.model = "gpt-fast";
  harness.adapter.settings.serviceTier = "fast";

  await harness.adapter.newSession();

  const request = harness.requests.findLast((call) => call.method === "thread/start");
  assert.ok(request, "newSession should start a thread");
  assert.equal(Object.hasOwn(request.params, "model"), false);
  assert.equal(Object.hasOwn(request.params, "serviceTier"), false);
});

test("service tier selection updates settings, handles default null, and follows server notifications", async () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, events, requests } = harness;
  adapter.thread = "thread-1";
  adapter.settings.model = "gpt-fast";

  await adapter.setServiceTier("fast");
  assert.deepEqual(requests.at(-1), {
    method: "thread/settings/update",
    params: { threadId: "thread-1", serviceTier: "fast" },
  });
  assert.equal(adapter.settings.serviceTier, "fast");
  assert.equal(events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, "fast");

  await adapter.setServiceTier("default");
  assert.deepEqual(requests.at(-1), {
    method: "thread/settings/update",
    params: { threadId: "thread-1", serviceTier: null },
  });
  assert.equal(adapter.settings.serviceTier, null);

  adapter.onNotification("thread/settings/updated", {
    threadId: "thread-1",
    threadSettings: { serviceTier: null },
  });
  assert.equal(events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, null);
  await assert.rejects(() => adapter.setServiceTier("turbo"), /supports default, fast/i);
});

test("resume reply synchronizes the service tier", async () => {
  const resumeHarness = adapterHarness({
    models: modelList,
    threadResponse: { thread: { id: "thread-resumed" }, model: "gpt-fast", serviceTier: "fast" },
  });
  await resumeHarness.start("thread-resumed");
  assert.equal(resumeHarness.requests.some((request) => request.method === "thread/resume"), true);
  assert.equal(resumeHarness.events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, "fast");
  resumeHarness.adapter.stopWatchdog();
});

test("setModel falls back from an unsupported tier and refreshes input and tier capabilities", async () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, events, requests } = harness;
  adapter.thread = "thread-1";
  adapter.settings.model = "gpt-fast";
  adapter.settings.serviceTier = "fast";

  await adapter.setModel("openai", "gpt-flex");

  assert.deepEqual(requests.findLast((request) => request.method === "thread/settings/update"), {
    method: "thread/settings/update",
    params: { threadId: "thread-1", model: "gpt-flex", effort: "low", serviceTier: "flex" },
  });
  assert.equal(adapter.settings.serviceTier, "flex");
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter((event) => event.type === "model").at(-1).model.input)), ["text"]);
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter((event) => event.type === "capabilities").at(-1).capabilities.serviceTiers)), [
    { id: "default", label: "Standard", description: "Use the standard service tier." },
    { id: "flex", label: "Flex", description: "Use the flexible tier." },
  ]);
  await assert.rejects(() => adapter.setModel("openai", "not-supported"), /no model/);

  const chat = chatHarness(adapter);
  for (const event of events.filter((event) => event.type === "service_tier" || event.type === "capabilities")) Chat.prototype.onEvent.call(chat, event);
  assert.equal(chat.state.commands.some((command) => command.name === "fast"), true);

  await adapter.setModel("openai", "gpt-standard");
  assert.equal(adapter.settings.serviceTier, null);
  const standardUpdate = requests.findLast((request) => request.method === "thread/settings/update");
  assert.equal(Object.hasOwn(standardUpdate.params, "serviceTier"), true);
  assert.equal(standardUpdate.params.serviceTier, null);
  for (const event of events.slice(-3)) if (event.type === "service_tier" || event.type === "capabilities") Chat.prototype.onEvent.call(chat, event);
  assert.equal(chat.state.commands.some((command) => command.name === "fast"), false);
});

test("setModel sends the standard tier when switching directly from fast to a model without fast", async () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, requests, events } = harness;
  adapter.thread = "thread-1";
  adapter.settings.model = "gpt-fast";
  adapter.settings.serviceTier = "fast";

  await adapter.setModel("openai", "gpt-standard");

  const update = requests.findLast((request) => request.method === "thread/settings/update");
  assert.equal(update.params.model, "gpt-standard");
  assert.equal(Object.hasOwn(update.params, "serviceTier"), true);
  assert.equal(update.params.serviceTier, null);
  assert.equal(adapter.settings.serviceTier, null);
  assert.equal(events.filter((event) => event.type === "service_tier").at(-1)?.serviceTier, null);
});

test("reselecting the same model retains an effective active tier absent from its declaration", async () => {
  const harness = adapterHarness({ models: modelList });
  const { adapter, requests, events } = harness;
  adapter.thread = "thread-1";
  adapter.settings.model = "gpt-active-tier-fallback";
  adapter.settings.serviceTier = "fast";

  const model = adapter.modelInfo(adapter.settings.model);
  assert.deepEqual(JSON.parse(JSON.stringify(adapter.serviceTierOptions(model, null).map((option) => option.id))), ["default", "flex"]);
  assert.deepEqual(JSON.parse(JSON.stringify(adapter.serviceTierOptions(model).map((option) => option.id))), ["default", "flex", "fast"]);

  await adapter.setModel("openai", "gpt-active-tier-fallback");

  const update = requests.findLast((request) => request.method === "thread/settings/update");
  assert.equal(Object.hasOwn(update.params, "serviceTier"), false);
  assert.equal(adapter.settings.serviceTier, "fast");
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter((event) => event.type === "capabilities").at(-1).capabilities.serviceTiers.map((option) => option.id))), ["default", "flex", "fast"]);
});

test("old app-server fallback keeps an explicit null on the next turn and clears it on a new thread", async () => {
  const harness = adapterHarness({ models: modelList, updateUnavailable: true });
  const { adapter, requests } = harness;
  adapter.thread = "thread-1";
  adapter.settings.model = "gpt-fast";

  await adapter.setServiceTier(null);
  assert.equal(Object.hasOwn(adapter.turnOverrides, "serviceTier"), true);
  assert.equal(adapter.turnOverrides.serviceTier, null);

  await adapter.sendTurn({ text: "hello" }, [], "message-1");
  assert.equal(Object.hasOwn(requests.findLast((request) => request.method === "turn/start").params, "serviceTier"), true);
  assert.equal(requests.findLast((request) => request.method === "turn/start").params.serviceTier, null);
  assert.deepEqual(JSON.parse(JSON.stringify(adapter.turnOverrides)), {});

  await adapter.setServiceTier(null);
  harness.setNextThreadResponse({ thread: { id: "thread-2" }, model: "gpt-fast", serviceTier: "fast" });
  await adapter.openThread(null);
  assert.deepEqual(JSON.parse(JSON.stringify(adapter.turnOverrides)), {});
  assert.equal(adapter.settings.serviceTier, "fast");
});

test("a tier fallback arriving during turn/start survives success and a failed retry", async () => {
  const harness = adapterHarness({ models: modelList, updateUnavailable: true });
  const { adapter, requests } = harness;
  adapter.thread = "thread-1";
  adapter.settings.model = "gpt-fast";
  adapter.settings.serviceTier = "fast";
  adapter.turnOverrides.serviceTier = "fast";
  let resolveTurn;
  harness.setNextTurnResponse(new Promise((resolve) => resolveTurn = resolve));

  const inFlight = adapter.sendTurn({ text: "first turn" }, [], "message-1");
  assert.equal(requests.findLast((request) => request.method === "turn/start").params.serviceTier, "fast");
  await adapter.setServiceTier(null);
  resolveTurn({ turn: { id: "turn-1" } });
  await inFlight;
  assert.equal(Object.hasOwn(adapter.turnOverrides, "serviceTier"), true);
  assert.equal(adapter.turnOverrides.serviceTier, null);

  let rejectTurn;
  harness.setNextTurnResponse(new Promise((_, reject) => rejectTurn = reject));
  const failedRetry = adapter.sendTurn({ text: "retry" }, [], "message-2");
  assert.equal(requests.findLast((request) => request.method === "turn/start").params.serviceTier, null);
  rejectTurn(new Error("temporary turn/start failure"));
  await assert.rejects(failedRetry, /temporary turn\/start failure/);
  assert.equal(adapter.turnOverrides.serviceTier, null);

  harness.setNextTurnResponse({ turn: { id: "turn-2" } });
  await adapter.sendTurn({ text: "retry again" }, [], "message-3");
  assert.equal(requests.findLast((request) => request.method === "turn/start").params.serviceTier, null);
  assert.equal(Object.hasOwn(adapter.turnOverrides, "serviceTier"), false);
});

test("Host control forwarding exposes set_service_tier and publishes its state field", async () => {
  const harness = adapterHarness({ models: modelList });
  harness.adapter.thread = "thread-1";
  harness.adapter.settings.model = "gpt-fast";
  await Chat.prototype.op.call({ requireAgent: () => harness.adapter }, "set_service_tier", { tier: "fast" });
  assert.deepEqual(requestsFor(harness.requests.at(-1)), {
    method: "thread/settings/update",
    params: { threadId: "thread-1", serviceTier: "fast" },
  });

  const chat = chatHarness(harness.adapter);
  Chat.prototype.onEvent.call(chat, { type: "service_tier", serviceTier: null });
  assert.equal(chat.state.serviceTier, null);
});

function requestsFor(request) {
  return JSON.parse(JSON.stringify(request));
}

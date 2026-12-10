import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AcpAdapter } from "../runtime/herdr-chat/host/acp-adapter.js";

const fixture = String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "normal";
const capture = process.argv[3];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const record = (value) => {
  if (capture) appendFileSync(capture, JSON.stringify(value) + "\n");
};

process.stdout.write("myflicker ACP startup banner\n");
process.stderr.write("ACP agent ready\n");

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    record({ method, params, herdrChatHost: process.env.HERDR_CHAT_HOST });
    if (mode === "initialize-fail") {
      send({ id, error: { code: -32001, message: "initialization refused" } });
      return;
    }
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "myflicker", version: "0.28.5" }, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (method === "session/new") {
    record({ method, params });
    send({ method: "session/update", params: { sessionId: "new-session", update: { sessionUpdate: "usage_update", used: 41, size: 2048 } } });
    send({ method: "session/update", params: { sessionId: "new-session", update: { sessionUpdate: "available_commands_update", availableCommands: [
      { name: "ask-matt", description: "Route the question" },
      { name: "compact", description: "Compact this session" },
    ] } } });
    const permissionOptionId = mode === "config-options-only-mode" ? "custom-permission-option" : "permission-profile";
    const resultModes = mode === "config-options-only-mode" ? null : {
      availableModes: mode === "legacy-mode-priority"
        ? [{ id: "default", name: "Legacy Ask", description: "Legacy ask mode" }, { id: "auto", name: "Legacy Auto" }]
        : [{ id: "default", name: "Ask", description: "Ask first" }, { id: "auto", name: "Auto" }],
      currentModeId: "default",
    };
    send({ id, result: {
      sessionId: "new-session",
      configOptions: [
        { id: "custom-model-options", category: "model", currentValue: "model-a", options: [{ name: "Models", options: [{ value: "model-a", name: "Model A" }, { value: "model-b", name: "Model B" }] }] },
        { id: "reasoning", category: "thought_level", currentValue: "high", options: [{ name: "Levels", values: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] },
        { id: permissionOptionId, category: "mode", currentValue: mode === "config-options-only-mode" ? "auto" : "default", options: [
          { value: "default", name: "Ask", description: "Ask first" },
          { value: "auto", name: "Auto", description: "Apply safe changes automatically" },
        ] },
      ],
      models: { availableModels: [{ modelId: "model-a", name: "Model A" }, { modelId: "model-b", name: "Model B" }], currentModelId: "model-a" },
      ...(resultModes ? { modes: resultModes } : {}),
    } });
    return;
  }
  if (method === "session/load") {
    record({ method, params });
    if (mode === "load-fail") {
      send({ id, error: { code: -32001, message: "session does not exist" } });
      return;
    }
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Earlier question" } } } });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Earlier answer" } } } });
    send({ id, result: { sessionId: mode === "absolute-transcript" ? "loaded-by-server" : params.sessionId } });
    return;
  }
  if (method === "session/prompt") {
    record({ method, params });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } } } });
    if (mode === "absolute-transcript") {
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    send({ id: "permission-1", method: "session/request_permission", params: {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "call-1", name: "write_file", title: "Write file", args: { path: "out.txt" } },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    } });
    globalThis.promptRequestId = id;
    return;
  }
  if (id === "permission-1") {
    record({ method: "permission-response", response: message });
    send({ method: "session/update", params: { sessionId: "new-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " done" } } } });
    send({ id: globalThis.promptRequestId, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 4, cachedReadTokens: 1 } } });
    return;
  }
  if (method === "session/list") {
    record({ method, params });
    send({ id, result: { sessions: [{ sessionId: "opaque/id.with.ext", title: "Saved chat", updatedAt: "2026-12-01T12:00:00Z", cwd: "/work" }] } });
    return;
  }
  if (method === "session/set_config_option" || method === "session/set_mode" || method === "session/set_model") {
    record({ method, params });
    send({ id, result: {} });
    return;
  }
  send({ id, result: {} });
});
`;

async function makeAgent(mode = "normal", overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "herdr-acp-test-"));
  const script = join(directory, "acp-agent.mjs");
  const capture = join(directory, "capture.jsonl");
  await writeFile(script, fixture);
  const events = [];
  const logs = [];
  const adapter = new AcpAdapter({
    id: "myflicker",
    name: "MyFlicker",
    command: process.execPath,
    transport: "acp",
    acpArgs: [script, mode, capture],
    args: [],
    cwd: directory,
    ...overrides,
  });
  const host = { emit: (event) => events.push(event), log: (line) => logs.push(line) };
  return { adapter, capture, directory, events, host, logs };
}

function waitFor(events, predicate, timeout = 3000) {
  const found = events.find(predicate);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const poll = () => {
      const event = events.find(predicate);
      if (event) {
        resolve(event);
      } else if (Date.now() >= deadline) reject(new Error("timed out waiting for ACP event"));
      else setTimeout(poll, 5);
    };
    poll();
  });
}

async function records(capture) {
  return (await readFile(capture, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("synthetic refs preserve slashes and extensions in ACP session IDs across adapter restarts", () => {
  const original = new AcpAdapter({ id: "myflicker", command: "myflicker", tuiResumeArgs: ["-r", "{id}"] });
  const sessionId = "opaque/id.with.ext.jsonl";
  const ref = original.sessionRef(sessionId);
  const restored = new AcpAdapter({ id: "myflicker", command: "myflicker", tuiResumeArgs: ["-r", "{id}"] });

  assert.match(ref, /opaque%2Fid\.with\.ext\.jsonl\.jsonl$/);
  assert.deepEqual(restored.tuiCommand(ref), ["myflicker", "-r", sessionId]);
});

test("ACP starts a new session, applies session metadata and streams prompt permissions and usage", async () => {
  const state = await makeAgent();
  try {
    const started = await state.adapter.start(null, state.host);
    assert.deepEqual(started, { streaming: false, hasHistory: false });
    assert.equal(state.events.find((event) => event.type === "version")?.version, "0.28.5");
    assert.equal(state.events.find((event) => event.type === "session")?.id, "new-session");
    assert.equal(state.events.find((event) => event.type === "model")?.model?.id, "model-a");
    assert.deepEqual(state.events.find((event) => event.type === "capabilities")?.capabilities?.thinkingLevels, ["low", "high"]);
    assert.equal(state.events.find((event) => event.type === "permission_mode")?.mode, "default");
    assert.deepEqual(await state.adapter.commands(), [
      { name: "ask-matt", description: "Route the question", source: "extension" },
      { name: "compact", description: "Compact this session", source: "extension" },
    ]);
    assert.deepEqual(await state.adapter.usage(), { contextTokens: 41, contextWindow: 2048, percent: 2.001953125, cost: null });
    assert.deepEqual((await state.adapter.listModels()).map(({ id, name }) => ({ id, name })), [
      { id: "model-a", name: "Model A" },
      { id: "model-b", name: "Model B" },
    ]);
    const listed = (await state.adapter.sessions.list("all"))[0];
    assert.equal(listed.path.endsWith("opaque%2Fid.with.ext.jsonl"), true);
    assert.deepEqual({ ...listed, path: undefined }, {
      path: undefined,
      name: "Saved chat",
      firstMessage: "Saved chat",
      modified: Date.parse("2026-12-01T12:00:00Z"),
      messageCount: null,
      cwd: "/work",
    });

    await state.adapter.setModel("myflicker", "model-b");
    await state.adapter.setThinking("low");
    await state.adapter.setPermissionMode("auto");
    const turn = await state.adapter.prompt({ id: "message-1", text: "Please write a file", images: [] });
    assert.deepEqual(turn, { disposition: "started" });
    const ask = await waitFor(state.events, (event) => event.type === "ask");
    assert.equal(ask.ask.kind, "permission");
    assert.equal(ask.ask.tool.name, "write_file");
    assert.deepEqual(ask.ask.choices.map((choice) => choice.kind), ["allow", "deny"]);
    state.adapter.answer(ask.ask.id, { choice: "allow_once" });
    await waitFor(state.events, (event) => event.type === "run_settled");

    const assistantEnd = state.events.findLast((event) => event.type === "assistant_end");
    assert.equal(assistantEnd.stopReason, "stop");
    assert.deepEqual(assistantEnd.usage, { input: 12, output: 4, cacheRead: 1, cacheWrite: 0, cost: null });
    assert.equal(state.events.some((event) => event.type === "assistant_delta" && event.delta === " done"), true);
    assert.ok(state.logs.some((line) => line.includes("stdout (not JSON): myflicker ACP startup banner")));
    assert.ok(state.logs.some((line) => line.includes("stderr: ACP agent ready")));
    const settingRequests = (await records(state.capture)).filter((entry) => entry.method === "session/set_config_option");
    assert.deepEqual(settingRequests.map((entry) => entry.params.configId), ["custom-model-options", "reasoning", "permission-profile"]);
    await state.adapter.switchSession(listed.path);
    const loadedIds = (await records(state.capture)).filter((entry) => entry.method === "session/load").map((entry) => entry.params.sessionId);
    assert.deepEqual(loadedIds, ["opaque/id.with.ext"]);
    const permissionReply = (await records(state.capture)).find((entry) => entry.method === "permission-response")?.response;
    assert.deepEqual(permissionReply, {
      jsonrpc: "2.0",
      id: "permission-1",
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    const initialize = (await records(state.capture)).find((entry) => entry.method === "initialize");
    assert.equal(initialize.params.clientInfo.name, "herdr-chat");
    assert.equal(initialize.params.clientCapabilities.elicitation.form !== undefined, true);
    assert.equal(initialize.herdrChatHost, "1");
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("ACP exposes config-option modes and applies a selected mode through its custom config id", async () => {
  const state = await makeAgent("config-options-only-mode");
  try {
    await state.adapter.start(null, state.host);
    const expectedModes = [
      { id: "default", label: "Ask", description: "Ask first" },
      { id: "auto", label: "Auto", description: "Apply safe changes automatically" },
    ];
    const capabilities = state.events.findLast((event) => event.type === "capabilities")?.capabilities;
    assert.deepEqual(capabilities?.permissionModes, expectedModes);
    assert.deepEqual(state.adapter.capabilities.permissionModes, expectedModes);
    assert.equal(state.events.findLast((event) => event.type === "permission_mode")?.mode, "auto");

    await state.adapter.setPermissionMode("default");
    const request = (await records(state.capture)).find((entry) => entry.method === "session/set_config_option");
    assert.deepEqual(request?.params, { sessionId: "new-session", configId: "custom-permission-option", value: "default" });
    assert.equal(state.events.findLast((event) => event.type === "permission_mode")?.mode, "default");
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("ACP keeps legacy permission modes ahead of config-option modes", async () => {
  const state = await makeAgent("legacy-mode-priority");
  try {
    await state.adapter.start(null, state.host);
    const expectedModes = [
      { id: "default", label: "Legacy Ask", description: "Legacy ask mode" },
      { id: "auto", label: "Legacy Auto" },
    ];
    assert.deepEqual(state.events.findLast((event) => event.type === "capabilities")?.capabilities?.permissionModes, expectedModes);
    assert.deepEqual(state.adapter.capabilities.permissionModes, expectedModes);
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("ACP resumes by history filename stem and turns session/load updates into Chat history", async () => {
  const state = await makeAgent();
  const sessionFile = join(state.directory, "myflicker-session-42.jsonl");
  try {
    const started = await state.adapter.start(sessionFile, state.host);
    assert.deepEqual(started, { streaming: false, hasHistory: true });
    const request = (await records(state.capture)).find((entry) => entry.method === "session/load");
    assert.equal(request.params.sessionId, "myflicker-session-42");
    assert.equal(request.params.sessionId.includes("/"), false);
    const history = await state.adapter.history();
    assert.equal(history.some((event) => event.type === "user_message" && event.text === "Earlier question"), true);
    assert.equal(history.some((event) => event.type === "assistant_end" && event.content.some((block) => block.text === "Earlier answer")), true);
    assert.equal(state.events.some((event) => event.type === "assistant_delta" && event.delta === "Earlier answer"), false);
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("MyFlicker JSONL refs remain the session file while ACP uses the loaded session id", async () => {
  const state = await makeAgent("absolute-transcript", {
    history: { driver: "myflicker-jsonl" },
    tuiResumeArgs: ["-r", "{id}"],
  });
  const projects = join(state.directory, ".myflicker", "projects");
  const transcript = join(projects, "sample", "sessions", "session-42.jsonl");
  await mkdir(join(projects, "sample", "sessions"), { recursive: true });
  await writeFile(transcript, "{}\n");

  try {
    const started = await state.adapter.start(transcript, state.host);
    assert.deepEqual(started, { streaming: false, hasHistory: true });
    assert.deepEqual(state.events.find((event) => event.type === "session"), {
      type: "session",
      id: "loaded-by-server",
      file: transcript,
      name: null,
    });
    assert.deepEqual(state.adapter.tuiCommand(transcript), [process.execPath, "-r", transcript]);
    assert.equal((await state.adapter.history()).some((event) => event.type === "assistant_end" && event.content.some((block) => block.text === "Earlier answer")), true);

    await state.adapter.switchSession(transcript);
    const turn = await state.adapter.prompt({ id: "resume-message", text: "Continue", images: [] });
    assert.deepEqual(turn, { disposition: "started" });
    await waitFor(state.events, (event) => event.type === "run_settled");

    const requests = await records(state.capture);
    assert.deepEqual(requests.filter((entry) => entry.method === "session/load").map((entry) => entry.params.sessionId), [transcript, transcript]);
    assert.equal(requests.find((entry) => entry.method === "session/prompt")?.params.sessionId, "loaded-by-server");
    assert.equal(state.events.some((event) => event.type === "assistant_delta" && event.delta === "Working"), true);
    assert.deepEqual(state.events.findLast((event) => event.type === "session"), {
      type: "session",
      id: "loaded-by-server",
      file: transcript,
      name: null,
    });
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("ACP reports the session/load failure with the requested session id", async () => {
  const state = await makeAgent("load-fail");
  try {
    await assert.rejects(
      state.adapter.start(join(state.directory, "missing-session.jsonl"), state.host),
      /session\/load.*missing-session.*session does not exist/i,
    );
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("ACP stops its stdio child when initialization fails", async () => {
  const state = await makeAgent("initialize-fail");
  try {
    await assert.rejects(state.adapter.start(null, state.host), /initialize failed: initialization refused/i);
    assert.equal(state.adapter.alive, false);
  } finally {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
  }
});

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import { answerAgyElicitation, handleAgyElicitationRequest } from "./agy-elicitation.js";

const CLIENT_INFO = { name: "herdr-chat", version: "0.1.0" };

const text = (value) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const errorText = (error) => error instanceof Error ? error.message : String(error);

function sessionRef(provider, sessionId) {
  return join(homedir(), ".local", "state", "herdr-chat", "acp", provider, `${encodeURIComponent(sessionId)}.jsonl`);
}

function sessionIdFromPath(ref) {
  const name = basename(String(ref));
  const stem = name.replace(/\.(?:jsonl|db|acp)$/i, "");
  try { return decodeURIComponent(stem); } catch { return stem; }
}

function existingMyFlickerTranscriptRef(provider, ref) {
  if (provider?.history?.driver !== "myflicker-jsonl" || typeof ref !== "string" || !isAbsolute(ref) || !/\.jsonl$/i.test(ref)) return null;
  try {
    return statSync(ref).isFile() ? ref : null;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function optionValues(option) {
  const values = [];
  const visit = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (Array.isArray(item?.options)) visit(item.options);
      else if (Array.isArray(item?.values)) visit(item.values);
      else if (typeof item?.value === "string") values.push(item);
    }
  };
  visit(option?.options);
  return values;
}

function normalizeCommands(raw) {
  if (!Array.isArray(raw)) return [];
  const commands = [];
  const positions = new Map();
  for (const item of raw) {
    if (typeof item?.name !== "string") continue;
    const name = item.name.trim().replace(/^\/+/, "");
    if (!name) continue;
    const command = { name, description: text(item.description) ?? "", source: "extension" };
    const index = positions.get(name);
    if (index === undefined) {
      positions.set(name, commands.length);
      commands.push(command);
    } else if (command.description) {
      commands[index] = command;
    }
  }
  return commands;
}

function normalizeModes(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => typeof item?.id === "string").map((item) => ({
    id: item.id,
    label: text(item.name) ?? item.id,
    ...(text(item.description) ? { description: item.description } : {}),
  }));
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const input = finite(raw.inputTokens) ?? finite(raw.input_tokens) ?? 0;
  const output = finite(raw.outputTokens) ?? finite(raw.output_tokens) ?? 0;
  const cacheRead = finite(raw.cachedReadTokens) ?? finite(raw.cache_read_tokens) ?? 0;
  const cacheWrite = finite(raw.cachedWriteTokens) ?? finite(raw.cache_write_tokens) ?? 0;
  if (!input && !output && !cacheRead && !cacheWrite) return undefined;
  return { input, output, cacheRead, cacheWrite, cost: null };
}

function stopReason(raw) {
  if (raw === "max_tokens" || raw === "max_turn_requests") return "length";
  if (raw === "cancelled") return "aborted";
  if (raw === "refusal") return "error";
  return "stop";
}

function toolOutput(update) {
  const parts = [];
  const images = [];
  for (const item of Array.isArray(update.content) ? update.content : []) {
    const content = item?.type === "content" ? item.content : item;
    if (content?.type === "text" && typeof content.text === "string") parts.push(content.text);
    else if (content?.type === "image" && typeof content.data === "string" && typeof content.mimeType === "string") {
      images.push({ data: content.data, mimeType: content.mimeType });
    } else if (content?.type === "diff") {
      const path = text(content.path) ?? "";
      const oldText = typeof content.oldText === "string" ? content.oldText : "";
      const newText = typeof content.newText === "string" ? content.newText : "";
      if (oldText || newText) parts.push(`--- ${path}\n+++ ${path}\n-${oldText}\n+${newText}`);
    }
  }
  if (!parts.length && update.rawOutput !== undefined && update.rawOutput !== null) {
    if (typeof update.rawOutput === "string") parts.push(update.rawOutput);
    else if (typeof update.rawOutput === "object") {
      const raw = update.rawOutput;
      const output = text(raw.output) ?? text(raw.content) ?? text(raw.error);
      if (output) parts.push(output);
      else {
        try { parts.push(JSON.stringify(raw, null, 2)); } catch {}
      }
    }
  }
  return { output: parts.join("\n"), images };
}

class AcpMapper {
  inAssistant = false;
  nextIndex = 0;
  openBlock = null;
  blocks = [];
  tools = new Map();
  pendingUser = null;
  turnStarted = null;

  reset() {
    this.inAssistant = false;
    this.nextIndex = 0;
    this.openBlock = null;
    this.blocks = [];
    this.tools.clear();
    this.pendingUser = null;
    this.turnStarted = null;
  }

  ensureAssistant(events) {
    if (this.inAssistant) return;
    this.inAssistant = true;
    this.nextIndex = 0;
    this.openBlock = null;
    this.blocks = [];
    this.turnStarted = Date.now();
    events.push({ type: "assistant_start" });
  }

  closeBlock(events) {
    if (!this.openBlock) return;
    const { index, kind } = this.openBlock;
    const block = this.blocks[index];
    this.openBlock = null;
    events.push({ type: "assistant_block_end", index, kind, ...(block ? { text: block.text } : {}) });
  }

  flushUser(events) {
    if (!this.pendingUser) return;
    const user = this.pendingUser;
    this.pendingUser = null;
    events.push({
      type: "user_message",
      text: user.text,
      images: user.images.length,
      ...(user.images.length ? { imageBlocks: user.images } : {}),
      source: "composer",
    });
  }

  finishTurn(options = {}) {
    const events = [];
    this.flushUser(events);
    if (!this.inAssistant) {
      if (options.stopReason === "error" || options.stopReason === "aborted") {
        events.push({ type: "assistant_start" }, {
          type: "assistant_end",
          content: [],
          stopReason: options.stopReason,
          ...(options.error ? { error: options.error } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.usage ? { usage: options.usage } : {}),
        });
      }
      return events;
    }
    this.closeBlock(events);
    events.push({
      type: "assistant_end",
      content: this.blocks,
      stopReason: options.stopReason ?? "stop",
      ...(options.error ? { error: options.error } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.usage ? { usage: options.usage } : {}),
      durationMs: Math.max(0, Date.now() - this.turnStarted),
    });
    this.inAssistant = false;
    this.nextIndex = 0;
    this.openBlock = null;
    this.blocks = [];
    this.turnStarted = null;
    this.tools.clear();
    return events;
  }

  update(update, { replay = false } = {}) {
    const events = [];
    const kind = text(update?.sessionUpdate);
    if (!kind) return events;
    if (kind === "user_message_chunk") {
      if (this.inAssistant) events.push(...this.finishTurn());
      const content = update.content;
      this.pendingUser ??= { text: "", images: [] };
      if (content?.type === "text" && typeof content.text === "string") this.pendingUser.text += content.text;
      else if (content?.type === "image" && typeof content.data === "string" && typeof content.mimeType === "string") {
        this.pendingUser.images.push({ data: content.data, mimeType: content.mimeType });
      }
      return events;
    }
    if (replay) this.flushUser(events);
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = update.content;
      const delta = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (!delta) return events;
      const blockKind = kind === "agent_thought_chunk" ? "thinking" : "text";
      this.ensureAssistant(events);
      if (this.openBlock && this.openBlock.kind !== blockKind) this.closeBlock(events);
      if (!this.openBlock) {
        const index = this.nextIndex++;
        this.openBlock = { index, kind: blockKind };
        this.blocks[index] = { type: blockKind, text: "" };
        events.push({ type: "assistant_block_start", index, kind: blockKind });
      }
      const block = this.blocks[this.openBlock.index];
      block.text += delta;
      events.push({ type: "assistant_delta", index: this.openBlock.index, kind: blockKind, delta });
      return events;
    }
    if (kind === "tool_call") {
      this.ensureAssistant(events);
      this.closeBlock(events);
      const callId = text(update.toolCallId) ?? `call_${this.nextIndex}`;
      const name = text(update.name) ?? text(update.title) ?? "tool";
      const args = update.args ?? update.rawInput ?? {};
      const index = this.nextIndex++;
      this.blocks[index] = { type: "toolCall", callId, name, args };
      this.tools.set(callId, { name, args, ended: false });
      events.push({ type: "tool_call", index, callId, name, args }, { type: "tool_started", callId, name, args });
      if (["completed", "failed", "cancelled"].includes(update.status)) events.push(this.endTool(update, callId, name, args));
      return events;
    }
    if (kind === "tool_call_update") {
      const callId = text(update.toolCallId);
      if (!callId) return events;
      let previous = this.tools.get(callId);
      const name = text(update.name) ?? previous?.name ?? text(update.title) ?? "tool";
      const args = update.args ?? update.rawInput ?? previous?.args ?? {};
      if (!previous) {
        this.ensureAssistant(events);
        this.closeBlock(events);
        const index = this.nextIndex++;
        this.blocks[index] = { type: "toolCall", callId, name, args };
        previous = { name, args, ended: false };
        this.tools.set(callId, previous);
        events.push({ type: "tool_call", index, callId, name, args }, { type: "tool_started", callId, name, args });
      }
      if (["completed", "failed", "cancelled"].includes(update.status)) {
        if (!previous.ended) events.push(this.endTool(update, callId, name, args));
      } else {
        const output = toolOutput(update).output;
        if (output) events.push({ type: "tool_progress", callId, name, args, output });
      }
      return events;
    }
    if (kind === "plan") {
      const steps = (Array.isArray(update.entries) ? update.entries : []).map((entry) => ({
        text: text(entry?.content) ?? text(entry?.text) ?? "",
        status: ["completed", "done"].includes(entry?.status) ? "completed" : ["in_progress", "active"].includes(entry?.status) ? "in_progress" : "pending",
      })).filter((step) => step.text);
      events.push({ type: "plan", steps });
    } else if (kind === "session_info_update") {
      const name = text(update.title);
      if (name) events.push({ type: "session", name });
    } else if (kind === "current_mode_update") {
      const mode = text(update.currentModeId);
      if (mode) events.push({ type: "permission_mode", mode });
    }
    return events;
  }

  endTool(update, callId, name, args) {
    const previous = this.tools.get(callId);
    if (previous?.ended) return null;
    if (previous) previous.ended = true;
    const result = toolOutput(update);
    return {
      type: "tool_ended",
      callId,
      name,
      args,
      isError: update.status === "failed" || (typeof update.rawOutput?.exit_code === "number" && update.rawOutput.exit_code !== 0),
      ...(update.status === "cancelled" ? { declined: true } : {}),
      output: result.output,
      ...(result.images.length ? { images: result.images } : {}),
      ...(update.rawOutput !== undefined ? { result: update.rawOutput } : {}),
    };
  }
}

export class AcpProcess {
  child;
  pid;
  exited = false;
  exitInfo = null;
  nextId = 1;
  pending = new Map();
  stderrTail = "";
  onNotification = () => {};
  onServerRequest = () => {};
  onStderrLine = () => {};
  onBadLine = () => {};
  onExit = () => {};
  exitWaiters = [];

  constructor({ command, args, cwd, env }) {
    this.child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.pid = this.child.pid;
    const stdout = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    stdout.on("line", (line) => this.route(line));
    const stderr = createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    stderr.on("line", (line) => {
      this.stderrTail = `${this.stderrTail}${line}\n`.slice(-8192);
      if (line.trim()) this.onStderrLine(line);
    });
    this.child.stdin?.on("error", () => {});
    this.child.on("error", (error) => {
      this.finishExit(null, null, error.message);
    });
    this.child.on("close", (code, signal) => this.finishExit(code, signal));
  }

  get stderr() {
    return this.stderrTail;
  }

  finishExit(code, signal, spawnError) {
    if (this.exited) return;
    this.exited = true;
    const info = { code, signal, stderr: this.stderrTail, ...(spawnError ? { spawnError } : {}) };
    this.exitInfo = info;
    for (const [id, request] of this.pending) {
      this.pending.delete(id);
      if (request.timer) clearTimeout(request.timer);
      request.reject(new Error(`${request.method} failed: ACP process exited${spawnError ? ` (${spawnError})` : ""}`));
    }
    this.onExit(info);
    for (const resolve of this.exitWaiters.splice(0)) resolve(info);
  }

  route(line) {
    let message;
    try { message = JSON.parse(line); } catch {
      this.onBadLine(line);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.onBadLine(line);
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) this.onServerRequest(message.id, message.method, message.params ?? {});
      else this.onNotification(message.method, message.params ?? {});
      return;
    }
    if (this.pending.has(message.id)) {
      const request = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (request.timer) clearTimeout(request.timer);
      if (message.error) request.reject(new Error(`${request.method} failed: ${String(message.error.message ?? "ACP request failed")}`));
      else request.resolve(message.result);
      return;
    }
    this.onBadLine(line);
  }

  write(message) {
    if (this.exited || !this.child.stdin || this.child.stdin.destroyed) return false;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    return true;
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.exited) {
        reject(new Error(`${method} failed: ACP process is not running`));
        return;
      }
      const request = { resolve, reject, method };
      if (timeoutMs > 0) request.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} failed: ACP process did not answer within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, request);
      if (!this.write({ id, method, params })) {
        this.pending.delete(id);
        if (request.timer) clearTimeout(request.timer);
        reject(new Error(`${method} failed: ACP process is not running`));
      }
    });
  }

  notify(method, params) {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  respond(id, result) {
    this.write({ id, result });
  }

  respondError(id, code, message) {
    this.write({ id, error: { code, message } });
  }

  waitExit() {
    if (this.exitInfo) return Promise.resolve(this.exitInfo);
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  signal(signal) {
    if (process.platform !== "win32" && this.pid) {
      try { process.kill(-this.pid, signal); return; } catch {}
    }
    this.child.kill(signal);
  }

  async stop(graceMs = 1500) {
    this.child.stdin?.end();
    if (this.exited) return;
    const waitForExit = (ms) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      this.waitExit().then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (await waitForExit(graceMs)) return;
    this.signal("SIGTERM");
    if (await waitForExit(1000)) return;
    this.signal("SIGKILL");
    await waitForExit(500);
  }

  killNow() {
    if (!this.exited) this.signal("SIGKILL");
  }
}

export class AcpAdapter {
  id;
  name;
  tools = { names: {} };
  opts;
  proc = null;
  host = null;
  mapper = new AcpMapper();
  sessionId = null;
  configOptions = [];
  availableModels = [];
  currentModelId = null;
  currentModeId = null;
  availableModes = [];
  availableCommands = [];
  contextUsed = null;
  contextWindow = null;
  loadedHistory = [];
  replayBuffer = null;
  activePrompt = false;
  promptGen = 0;
  aborting = false;
  fresh = false;
  supportsImages = false;
  asks = new Map();
  titles = new Map();
  sessionRefs = new Map();

  constructor(opts) {
    this.opts = opts;
    this.id = opts.id;
    this.name = opts.name ?? opts.label ?? opts.id;
  }

  get capabilities() {
    return {
      steer: false,
      followUp: true,
      thinkingLevels: optionValues(this.configOption("thought_level")).map((option) => option.value),
      permissions: true,
      permissionModes: this.permissionModes(),
      extensionUi: false,
      compact: false,
      compactInstructions: false,
      rename: false,
      fork: false,
      images: this.supportsImages,
      cost: false,
      tui: Array.isArray(this.opts.tuiResumeArgs) && this.opts.tuiResumeArgs.length > 0,
    };
  }

  sessionRef(sessionId) {
    const ref = sessionRef(this.id, sessionId);
    this.sessionRefs.set(ref, sessionId);
    return ref;
  }

  sessionIdFromRef(ref) {
    const source = String(ref);
    return existingMyFlickerTranscriptRef(this.opts, source) ?? this.sessionRefs.get(source) ?? sessionIdFromPath(source);
  }

  get alive() {
    return Boolean(this.proc && !this.proc.exited);
  }

  emit(event) {
    this.host?.emit(event);
  }

  emitAll(events) {
    for (const event of events) if (event) this.emit(event);
  }

  require() {
    if (!this.proc || this.proc.exited) throw new Error(`${this.name} is not running. Use /reload to restart it.`);
    return this.proc;
  }

  requireSession() {
    if (!this.sessionId) throw new Error(`${this.name} has no session open. Use /reload to restart it.`);
    return this.sessionId;
  }

  configOption(id) {
    return this.configOptions.find((option) => option?.id === id || option?.category === id);
  }

  permissionModes() {
    if (this.availableModes.length) return this.availableModes;
    return optionValues(this.configOption("mode")).map((option) => ({
      id: option.value,
      label: text(option.name) ?? option.value,
      ...(text(option.description) ? { description: option.description } : {}),
    }));
  }

  modelInfo() {
    const option = this.configOption("model");
    const optionId = text(option?.currentValue);
    if (optionId) {
      const selected = optionValues(option).find((item) => item.value === optionId);
      const thought = this.configOption("thought_level");
      return {
        provider: this.id,
        id: optionId,
        name: text(selected?.name) ?? optionId,
        reasoning: optionValues(thought).length > 0,
        contextWindow: this.contextWindow,
        input: this.supportsImages ? ["text", "image"] : ["text"],
      };
    }
    const id = this.currentModelId ?? "default";
    const selected = this.availableModels.find((model) => model.modelId === id);
    return {
      provider: this.id,
      id,
      name: selected?.name ?? id,
      reasoning: true,
      contextWindow: this.contextWindow,
      input: this.supportsImages ? ["text", "image"] : ["text"],
    };
  }

  emitConfigState() {
    const thought = this.configOption("thought_level");
    const thinkingLevels = optionValues(thought).map((option) => option.value);
    const mode = text(this.configOption("mode")?.currentValue) ?? this.currentModeId;
    this.emit({ type: "model", model: this.modelInfo() });
    this.emit({ type: "capabilities", capabilities: { thinkingLevels, permissionModes: this.permissionModes(), images: this.supportsImages } });
    if (text(thought?.currentValue)) this.emit({ type: "thinking", level: thought.currentValue });
    if (mode) {
      this.currentModeId = mode;
      this.emit({ type: "permission_mode", mode });
    }
  }

  applySessionMeta(result = {}) {
    if (Array.isArray(result.configOptions)) this.configOptions = result.configOptions;
    if (result.models && typeof result.models === "object") {
      if (Array.isArray(result.models.availableModels)) this.availableModels = result.models.availableModels.filter((model) => typeof model?.modelId === "string").map((model) => ({ modelId: model.modelId, name: text(model.name) ?? model.modelId }));
      if (typeof result.models.currentModelId === "string") this.currentModelId = result.models.currentModelId;
    }
    if (result.modes && typeof result.modes === "object") {
      if (Array.isArray(result.modes.availableModes)) this.availableModes = normalizeModes(result.modes.availableModes);
      if (typeof result.modes.currentModeId === "string") this.currentModeId = result.modes.currentModeId;
    }
    this.emitConfigState();
  }

  resetRunState() {
    this.activePrompt = false;
    this.promptGen++;
    this.aborting = false;
    for (const [id, ask] of this.asks) {
      if (ask.kind === "permission") this.emit({ type: "ask_closed", id });
    }
    this.asks.clear();
  }

  promptBlocks(prompt) {
    const blocks = [];
    if (prompt.text) blocks.push({ type: "text", text: prompt.text });
    for (const image of prompt.images ?? []) blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
    return blocks;
  }

  async start(session, host) {
    this.host = host;
    this.mapper.reset();
    this.resetRunState();
    this.loadedHistory = [];
    this.replayBuffer = null;
    this.sessionId = null;
    const command = this.opts.command;
    const args = [...(this.opts.acpArgs ?? []), ...(this.opts.args ?? [])];
    if (!command) throw new Error(`${this.name} has no ACP command configured`);
    if (this.opts.transport && this.opts.transport !== "acp") throw new Error(`${this.name} uses unsupported transport "${this.opts.transport}"`);
    host.log(`spawn ${command} ${args.join(" ")}`.trim());
    const env = { ...globalThis.process.env, HERDR_CHAT_HOST: "1" };
    const childProcess = new AcpProcess({ command, args, cwd: this.opts.cwd, env });
    this.proc = childProcess;
    childProcess.onNotification = (method, params) => this.proc === childProcess && this.onNotification(method, params);
    childProcess.onServerRequest = (id, method, params) => this.proc === childProcess && this.onServerRequest(id, method, params);
    childProcess.onStderrLine = (line) => this.proc === childProcess && host.log(`${this.id} stderr: ${line.slice(0, 300)}`);
    childProcess.onBadLine = (line) => this.proc === childProcess && host.log(`${this.id} stdout (not JSON): ${line.slice(0, 200)}`);
    childProcess.onExit = (info) => {
      if (this.proc !== childProcess) return;
      this.proc = null;
      this.resetRunState();
      host.emit({
        type: "exited",
        code: info.code,
        signal: info.signal,
        stderrTail: info.stderr,
        ...(info.spawnError ? { spawnError: info.spawnError } : {}),
        command,
      });
    };
    try {
      const initialized = await childProcess.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
        clientInfo: CLIENT_INFO,
      }, 30000);
      this.supportsImages = initialized?.agentCapabilities?.promptCapabilities?.image === true;
      this.emit({ type: "version", version: text(initialized?.agentInfo?.version) ?? null });
      if (session) return await this.openExistingSession(childProcess, session);
      await this.openNewSession(childProcess);
      return { streaming: false, hasHistory: false };
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async openNewSession(process) {
    this.mapper.reset();
    this.resetRunState();
    this.loadedHistory = [];
    this.contextUsed = null;
    this.contextWindow = null;
    const result = await process.request("session/new", { cwd: this.opts.cwd, mcpServers: [] }, 30000);
    const sessionId = typeof result?.sessionId === "string" ? result.sessionId : "";
    if (!sessionId) throw new Error(`${this.name} did not return a sessionId from session/new`);
    this.sessionId = sessionId;
    this.fresh = true;
    this.emit({ type: "session", id: sessionId, file: null, name: null });
    this.applySessionMeta(result);
  }

  async openExistingSession(process, sessionRefValue) {
    const sourceTranscript = existingMyFlickerTranscriptRef(this.opts, String(sessionRefValue));
    const sessionId = sourceTranscript ?? this.sessionIdFromRef(sessionRefValue);
    if (!sessionId || !sessionId.trim()) throw new Error(`Invalid ACP session reference: ${sessionRefValue}`);
    const previousSessionId = this.sessionId;
    this.sessionId = sessionId;
    this.mapper.reset();
    this.resetRunState();
    this.replayBuffer = [];
    this.loadedHistory = [];
    try {
      const result = await process.request("session/load", { sessionId, cwd: this.opts.cwd, mcpServers: [] }, 30000);
      this.sessionId = typeof result?.sessionId === "string" && result.sessionId.length ? result.sessionId : sessionId;
      this.loadedHistory = [...this.replayBuffer, ...this.mapper.finishTurn({ stopReason: "stop", model: this.modelRef() })];
      this.replayBuffer = null;
      this.fresh = false;
      const file = sourceTranscript ?? this.sessionRef(this.sessionId);
      if (sourceTranscript && file === sourceTranscript) this.sessionRefs.set(sourceTranscript, this.sessionId);
      this.emit({ type: "session", id: this.sessionId, file, name: text(result?.title) ?? this.titles.get(sessionId) ?? null });
      this.applySessionMeta(result);
      return { streaming: false, hasHistory: this.loadedHistory.length > 0 };
    } catch (error) {
      this.sessionId = previousSessionId;
      this.replayBuffer = null;
      throw new Error(`session/load for "${sessionId}" failed: ${errorText(error)}`, { cause: error });
    }
  }

  async dispose() {
    const process = this.proc;
    this.proc = null;
    this.resetRunState();
    if (process) await process.stop();
  }

  kill() {
    const process = this.proc;
    this.proc = null;
    this.resetRunState();
    process?.killNow();
  }

  onNotification(method, params) {
    if (method !== "session/update") return;
    const sessionId = text(params?.sessionId);
    if (this.sessionId && sessionId && sessionId !== this.sessionId) return;
    const update = params?.update;
    if (!update || typeof update !== "object") return;
    const kind = text(update.sessionUpdate);
    if (!kind) return;
    this.emit({ type: "heartbeat" });
    if (kind === "available_commands_update") {
      if (Array.isArray(update.availableCommands)) {
        this.availableCommands = normalizeCommands(update.availableCommands);
        this.emit({ type: "commands", commands: this.availableCommands });
      }
      return;
    }
    if (kind === "usage_update") {
      const used = finite(update.used);
      const size = finite(update.size);
      let changed = false;
      if (used !== undefined && used !== this.contextUsed) {
        this.contextUsed = used;
        changed = true;
      }
      if (size !== undefined && size > 0 && size !== this.contextWindow) {
        this.contextWindow = size;
        changed = true;
      }
      if (changed) this.emit({ type: "usage_update" });
      return;
    }
    if (kind === "config_option_update") {
      if (Array.isArray(update.configOptions)) {
        this.configOptions = update.configOptions;
        this.emitConfigState();
      }
      return;
    }
    if (kind === "available_models_update") {
      if (Array.isArray(update.availableModels)) this.availableModels = update.availableModels.filter((model) => typeof model?.modelId === "string").map((model) => ({ modelId: model.modelId, name: text(model.name) ?? model.modelId }));
      if (typeof update.currentModelId === "string") this.currentModelId = update.currentModelId;
      this.emitConfigState();
      return;
    }
    if (kind === "available_modes_update") {
      if (Array.isArray(update.availableModes)) this.availableModes = normalizeModes(update.availableModes);
      this.emitConfigState();
      return;
    }
    if (kind === "current_mode_update") {
      const mode = text(update.currentModeId);
      if (mode) {
        this.currentModeId = mode;
        const option = this.configOption("mode");
        if (option) option.currentValue = mode;
      }
    }
    const events = this.mapper.update(update, { replay: this.replayBuffer !== null });
    if (this.replayBuffer !== null) {
      for (const event of events) {
        if (event.type === "session" || event.type === "permission_mode") this.emit(event);
        else this.replayBuffer.push(event);
      }
    } else this.emitAll(events);
  }

  onServerRequest(id, method, params) {
    if (method === "elicitation/create") {
      handleAgyElicitationRequest(id, params, this.asks, {
        respond: (requestId, result) => this.proc?.respond(requestId, result),
        emit: (event) => this.emit(event),
      });
      return;
    }
    if (method === "session/request_permission") {
      const askId = `acp-perm-${String(id)}`;
      const toolCall = params.toolCall ?? {};
      const options = Array.isArray(params.options) ? params.options : [];
      const choices = options.filter((option) => typeof option?.optionId === "string").map((option) => ({
        id: option.optionId,
        label: text(option.name) ?? option.optionId,
        kind: option.kind === "allow_once" ? "allow" : option.kind === "allow_always" ? "allow_always" : ["reject_once", "reject_always"].includes(option.kind) ? "deny" : "other",
      }));
      if (!choices.length) choices.push({ id: "allow_once", label: "Allow once", kind: "allow" }, { id: "reject_once", label: "Deny", kind: "deny" });
      this.asks.set(askId, { kind: "permission", rpcId: id, optionIds: new Set(choices.map((choice) => choice.id)) });
      const toolName = text(toolCall.name) ?? text(toolCall.title);
      this.emit({ type: "ask", ask: {
        id: askId,
        kind: "permission",
        title: text(toolCall.title) ?? (toolName ? `Allow ${toolName}?` : "Allow action?"),
        ...(toolName ? { tool: { name: toolName, args: toolCall.args ?? toolCall.rawInput, ...(text(toolCall.toolCallId) ? { callId: toolCall.toolCallId } : {}) } } : {}),
        choices,
      } });
      return;
    }
    this.proc?.respondError(id, -32601, `Unsupported client method: ${method}`);
  }

  answer(askId, answer) {
    const open = this.asks.get(askId);
    if (!open) return;
    if (open.kind === "elicitation") {
      answerAgyElicitation(askId, answer, this.asks, {
        respond: (id, result) => this.proc?.respond(id, result),
        emit: (event) => this.emit(event),
      });
      return;
    }
    this.asks.delete(askId);
    if (answer?.cancelled) this.proc?.respond(open.rpcId, { outcome: { outcome: "cancelled" } });
    else if (typeof answer?.choice === "string" && open.optionIds.has(answer.choice)) this.proc?.respond(open.rpcId, { outcome: { outcome: "selected", optionId: answer.choice } });
    else this.proc?.respond(open.rpcId, { outcome: { outcome: "cancelled" } });
  }

  async prompt(prompt) {
    const process = this.require();
    const sessionId = this.requireSession();
    const blocks = this.promptBlocks(prompt);
    if (!blocks.length) throw new Error("Nothing to send");
    if (this.activePrompt) throw new Error(`${this.name} is still working: send it after this run, or press Esc to stop.`);
    this.activePrompt = true;
    this.aborting = false;
    this.mapper.reset();
    const generation = this.promptGen;
    this.emit({ type: "user_message", text: prompt.lead ? prompt.lead.rest : prompt.text, images: (prompt.images ?? []).length, ...prompt.images?.length ? { imageBlocks: prompt.images } : {}, ...prompt.lead?.skills?.length ? { skills: prompt.lead.skills } : {}, clientId: prompt.id });
    this.emit({ type: "run_started" });
    if (this.fresh) {
      this.fresh = false;
      this.emit({ type: "session", file: this.sessionRef(sessionId) });
    }
    process.request("session/prompt", { sessionId, prompt: blocks }, 0).then(
      (result) => this.settle(process, generation, { stopReason: stopReason(result?.stopReason), usage: normalizeUsage(result?.usage) }),
      (error) => {
        if (this.proc !== process) return;
        this.settle(process, generation, { stopReason: "error", error: errorText(error) });
      },
    );
    return { disposition: "started" };
  }

  settle(process, generation, result) {
    if (this.proc !== process || generation !== this.promptGen) return;
    const aborted = this.aborting;
    this.activePrompt = false;
    this.aborting = false;
    this.emitAll(this.mapper.finishTurn({
      stopReason: aborted ? "aborted" : result.stopReason,
      model: this.modelRef(),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(!aborted && result.error ? { error: result.error } : {}),
    }));
    this.emit({ type: "turn_end" });
    this.emit({ type: "run_settled", aborted });
  }

  async clearQueue() {
    return [];
  }

  abort() {
    if (!this.proc || this.proc.exited || !this.sessionId) return;
    this.aborting = true;
    for (const [id, ask] of this.asks) {
      this.asks.delete(id);
      if (ask.kind === "permission") this.proc.respond(ask.rpcId, { outcome: { outcome: "cancelled" } });
      this.emit({ type: "ask_closed", id });
    }
    this.proc.notify("session/cancel", { sessionId: this.sessionId });
  }

  async history() {
    return this.loadedHistory;
  }

  sessions = {
    kind: "agent",
    list: async (scope) => {
      const params = scope === "cwd" ? { cwd: this.opts.cwd } : {};
      const result = await this.require().request("session/list", params, 15000);
      const sessions = Array.isArray(result?.sessions) ? result.sessions : [];
      return sessions.filter((session) => typeof session?.sessionId === "string").map((session) => {
        const updatedAt = text(session.updatedAt);
        const modified = updatedAt ? Date.parse(updatedAt) || 0 : 0;
        const name = text(session.title) ?? null;
        const path = text(session.path) ?? text(session.file) ?? this.sessionRef(session.sessionId);
        this.titles.set(session.sessionId, name);
        this.sessionRefs.set(path, session.sessionId);
        return {
          path,
          name,
          firstMessage: name ?? session.sessionId,
          modified,
          messageCount: finite(session.messageCount) ?? null,
          cwd: text(session.cwd) ?? null,
        };
      });
    },
  };

  async listModels() {
    const option = this.configOption("model");
    const options = optionValues(option);
    if (options.length) return options.map((item) => ({
      provider: this.id,
      id: item.value,
      name: text(item.name) ?? item.value,
      reasoning: true,
      enabled: true,
    }));
    return this.availableModels.map((model) => ({ provider: this.id, id: model.modelId, name: model.name, reasoning: true, enabled: true }));
  }

  async commands() {
    return this.availableCommands;
  }

  async usage() {
    const used = this.contextUsed;
    const size = this.contextWindow;
    return { contextTokens: used, contextWindow: size, percent: used !== null && size !== null && size > 0 ? Math.min(100, used / size * 100) : null, cost: null };
  }

  modelRef() {
    const model = this.modelInfo();
    return `${model.provider}/${model.id}`;
  }

  async setModel(_provider, id) {
    const process = this.require();
    const sessionId = this.requireSession();
    const option = this.configOption("model");
    if (option && optionValues(option).some((item) => item.value === id)) {
      const result = await process.request("session/set_config_option", { sessionId, configId: option.id, value: id }, 15000);
      if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions;
      else option.currentValue = id;
      this.emitConfigState();
      return;
    }
    await process.request("session/set_model", { sessionId, modelId: id }, 15000);
    this.currentModelId = id;
    this.emitConfigState();
  }

  async setThinking(level) {
    const process = this.require();
    const sessionId = this.requireSession();
    const option = this.configOption("thought_level");
    if (!option) throw new Error(`${this.name} does not expose a thinking-level option.`);
    const result = await process.request("session/set_config_option", { sessionId, configId: option.id, value: level }, 15000);
    if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions;
    else option.currentValue = level;
    this.emitConfigState();
  }

  async setPermissionMode(mode) {
    const process = this.require();
    const sessionId = this.requireSession();
    const modeOption = this.configOption("mode");
    if (modeOption && optionValues(modeOption).some((item) => item.value === mode)) {
      const result = await process.request("session/set_config_option", { sessionId, configId: modeOption.id, value: mode }, 15000);
      if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions;
      else modeOption.currentValue = mode;
    } else await process.request("session/set_mode", { sessionId, modeId: mode }, 15000);
    this.currentModeId = mode;
    const modeOptionAfter = this.configOption("mode");
    if (modeOptionAfter) modeOptionAfter.currentValue = mode;
    this.emit({ type: "permission_mode", mode });
  }

  async newSession() {
    await this.openNewSession(this.require());
  }

  async switchSession(path) {
    await this.openExistingSession(this.require(), path);
  }

  async setName() {
    throw new Error(`${this.name} does not support renaming sessions.`);
  }

  async compact() {
    throw new Error(`${this.name} does not support compacting sessions from chat.`);
  }

  tuiCommand(session) {
    const resume = this.opts.tuiResumeArgs;
    if (!Array.isArray(resume) || !resume.length) throw new Error(`Continuing ${this.name} as a terminal is not configured.`);
    const sessionId = this.sessionIdFromRef(session);
    return [this.opts.command, ...resume.map((arg) => String(arg).replaceAll("{id}", sessionId).replaceAll("{ref}", session))];
  }
}

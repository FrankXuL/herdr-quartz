#!/usr/bin/env node

import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFile = promisify(nodeExecFile);
const HISTORY_DRIVERS = new Set(["claude-jsonl", "codex-jsonl", "agy-jsonl", "pi-jsonl", "myflicker-jsonl"]);
const MAX_FIRST_MESSAGE = 200;
const MAX_PREVIEW_TEXT = 1600;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;

const defaultAppHome = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function providerModule(name, appHome) {
  const installed = path.join(appHome, "data", "quartz", "providers", `${name}.mjs`);
  try {
    await fs.access(installed);
    return await import(pathToFileURL(installed).href);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../runtime/providers", `${name}.mjs`);
  return import(pathToFileURL(source).href);
}

async function providerContext(appHome = defaultAppHome()) {
  const [registry, paths] = await Promise.all([
    providerModule("registry", appHome),
    providerModule("history-paths", appHome),
  ]);
  return { appHome, providers: registry.providerStatuses({ appHome }), paths };
}

function historyProviders(providers) {
  return providers.filter((provider) => HISTORY_DRIVERS.has(provider.history?.driver));
}

function historyRoot(provider, { home, env, paths }) {
  const history = provider.history;
  const rootDir = String(history.rootDir ?? "");
  const segments = rootDir.split(/[\\/]+/).filter(Boolean);
  const override = history.envRoot && typeof env[history.envRoot] === "string" && env[history.envRoot]
    ? env[history.envRoot]
    : null;
  if (path.isAbsolute(rootDir)) return path.resolve(rootDir);
  if (history.driver === "pi-jsonl") return path.resolve(override || path.join(home, ...segments));
  if (history.driver === "myflicker-jsonl") return paths.myflickerProjectsRoot({ home, configHome: override, rootDir });
  if (override) {
    if (["claude-jsonl", "codex-jsonl", "agy-jsonl"].includes(history.driver)) {
      return path.resolve(override, ...segments.slice(1));
    }
    return path.resolve(override);
  }
  return path.resolve(home, ...segments);
}

function historyRoots(provider, options) {
  const primary = historyRoot(provider, options);
  const history = provider.history;
  if (provider.id !== "myflicker" || history.driver !== "myflicker-jsonl" || history.rootDir !== ".myflicker/projects") {
    return [primary];
  }
  const override = history.envRoot && typeof options.env[history.envRoot] === "string" && options.env[history.envRoot]
    ? options.env[history.envRoot]
    : null;
  return options.paths.myflickerProjectsRoots({
    home: options.home,
    configHome: override,
    rootDir: history.rootDir,
    alternateRootDirs: history.alternateRootDirs ?? [],
  });
}

function json(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter((part) => ["text", "input_text", "output_text", "plain_text"].includes(part?.type) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function trimText(value, max) {
  const text = String(value ?? "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

const INJECTED_CONTEXT_BLOCK_RE = /<(system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;
const UNCLOSED_LEADING_CONTEXT_RE = /^\s*<(system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*$/i;

export function stripInjectedContext(value) {
  let text = String(value ?? "");
  if (!text) return "";
  text = text.replace(INJECTED_CONTEXT_BLOCK_RE, "\n");
  if (UNCLOSED_LEADING_CONTEXT_RE.test(text)) return "";
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function mergeAssistantText(previous, next) {
  if (!previous) return next;
  if (!next || previous === next || previous.startsWith(next)) return previous;
  if (next.startsWith(previous)) return next;
  return `${previous}\n${next}`;
}

function makeTurnCollector(retain) {
  const turns = [];
  const seen = new Map();
  let messageCount = 0;
  let firstMessage = "";

  return {
    turns,
    get messageCount() { return messageCount; },
    get firstMessage() { return firstMessage; },
    add(role, rawText, key = null) {
      const text = String(rawText ?? "").trim();
      if (!text) return;
      if (key && seen.has(key)) {
        const existing = seen.get(key);
        if (existing) existing.text = mergeAssistantText(existing.text, text);
        return;
      }
      const item = { role, text, key };
      if (key) seen.set(key, retain > 0 ? item : null);
      if (role === "user" && !firstMessage) firstMessage = text;
      messageCount++;
      if (retain > 0) {
        turns.push(item);
        if (turns.length > retain) {
          const removed = turns.shift();
          if (removed.key && seen.get(removed.key) === removed) seen.set(removed.key, null);
        }
      }
    },
  };
}

function normalizeProvider(value) {
  return String(value ?? "").toLowerCase();
}

function timestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function normalizeCwd(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const resolved = path.resolve(value);
  try { return await fs.realpath(resolved); } catch { return resolved; }
}

async function sameCwd(left, right) {
  const [a, b] = await Promise.all([normalizeCwd(left), normalizeCwd(right)]);
  return Boolean(a && b && a === b);
}

export function encodeClaudeProject(cwd) {
  let encoded = cwd.replace(/[^A-Za-z0-9]/g, "-");
  if (encoded.length > 200) encoded = `${encoded.slice(0, 200)}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`;
  return encoded;
}

async function* jsonl(file) {
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const row = json(line);
      if (object(row)) yield row;
    }
  } catch {
    // A partially written or unreadable transcript should not hide its valid prefix.
  } finally {
    lines.close();
    input.destroy();
  }
}

export function parseClaudeTurn(row) {
  if (row.isSidechain === true) return null;
  const message = object(row.message) ?? {};
  if (message.isSidechain === true) return null;
  if (row.type === "user") {
    if (row.isMeta === true || row.isCompactSummary === true || message.isMeta === true || message.isCompactSummary === true) return null;
    const content = message.content ?? row.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result")) return null;
    let text = textOf(content);
    const command = /^<command-name>\/?([^<]*)<\/command-name>[\s\S]*?(?:<command-args>([\s\S]*?)<\/command-args>)?/.exec(text.trim());
    if (command) text = `/${command[1].trim()}${command[2]?.trim() ? ` ${command[2].trim()}` : ""}`;
    if (/^<local-command-(?:stdout|stderr|caveat)>/.test(text.trim()) || /^\[Request interrupted by user/.test(text.trim())) return null;
    text = stripInjectedContext(text);
    if (!text) return null;
    return { role: "user", text };
  }
  if (row.type === "assistant") {
    const content = message.content ?? row.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result")) return null;
    return { role: "assistant", text: textOf(content), key: typeof message.id === "string" ? `claude:${message.id}` : null };
  }
  return null;
}

async function readClaude(file, retain) {
  const collector = makeTurnCollector(retain);
  let title = null;
  let cwd = null;
  for await (const row of jsonl(file)) {
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    if (row.type === "custom-title" && typeof row.customTitle === "string" && row.customTitle.trim()) title = row.customTitle.trim();
    if (row.type === "session_info" && typeof row.name === "string" && row.name.trim()) title = row.name.trim();
    const turn = parseClaudeTurn(row);
    if (turn) collector.add(turn.role, turn.text, turn.key);
  }
  return { ...collector, title, cwd };
}

export function parseCodexTurn(row) {
  const payload = object(row.payload) ?? {};
  if (row.type === "event_msg") {
    if (payload.type === "user_message") {
      return codexUserTurn(payload.text ?? payload.message ?? payload.content, { source: "event", turnId: payload.turn_id ?? null });
    }
    if (payload.type === "item_completed" && payload.item?.type === "UserMessage") {
      return codexUserTurn(payload.item.content ?? payload.item.text, {
        source: "event",
        turnId: payload.turn_id ?? null,
        key: payload.item.id ? `codex:user:${payload.item.id}` : null,
      });
    }
    return null;
  }
  if (row.type !== "response_item") return null;
  if (payload.type === "message" && ["user", "assistant"].includes(payload.role)) {
    if (payload.recipient || payload.source === "agent" || payload.isAgent === true) return null;
    const blocks = Array.isArray(payload.content)
      ? payload.content.filter((part) => ["text", "input_text", "output_text"].includes(part?.type))
      : payload.content;
    const turnId = payload.turn_id ?? row.turn_id ?? null;
    const key = payload.role === "assistant" && typeof turnId === "string" ? `codex:assistant:${turnId}` : null;
    if (payload.role === "user") return codexUserTurn(blocks, { key, source: "response_item", turnId });
    const text = textOf(blocks);
    return { role: payload.role, text, key, source: "response_item", turnId };
  }
  return null;
}

function codexUserText(value) {
  const raw = object(value) ? textOf(value.text ?? value.content) : textOf(value);
  const leadingTemplate = /^\s*(?:<environment_context(?:\s[^>]*)?>[\s\S]*?<\/environment_context\s*>|<AGENTS\.md(?:\s[^>]*)?>[\s\S]*?<\/AGENTS\.md\s*>|# AGENTS\.md instructions for [^\r\n]+\r?\n[ \t]*\r?\n[ \t]*<INSTRUCTIONS(?:\s[^>]*)?>[\s\S]*?<\/INSTRUCTIONS\s*>|<permissions instructions(?:\s[^>]*)?>[\s\S]*?<\/permissions instructions\s*>)[ \t]*(?:\r?\n)?/i;
  let text = raw;
  let previous;
  do {
    previous = text;
    text = text.replace(leadingTemplate, "");
  } while (text !== previous);
  return stripInjectedContext(text);
}

function codexUserTurn(value, metadata) {
  const text = codexUserText(value);
  return text ? { role: "user", text, ...metadata } : null;
}

async function readCodex(file, retain) {
  const collector = makeTurnCollector(retain);
  let cwd = null;
  let title = null;
  const turns = [];
  let hasUserEvents = false;
  for await (const row of jsonl(file)) {
    if (row.type === "session_meta") {
      const payload = object(row.payload) ?? {};
      if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
      title = title ?? payload.name ?? payload.title ?? null;
    }
    const turn = parseCodexTurn(row);
    if (!turn) continue;
    if (turn.role === "user" && turn.source === "event") hasUserEvents = true;
    turns.push(turn);
  }
  for (const turn of turns) {
    if (turn.role === "user" && hasUserEvents && turn.source !== "event") continue;
    collector.add(turn.role, turn.text, turn.key);
  }
  return { ...collector, title: typeof title === "string" && title.trim() ? title.trim() : null, cwd };
}

function isCodexSubagentMeta(payload) {
  if (!object(payload)) return false;
  if (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()) return true;
  if (payload.source && typeof payload.source === "object" && payload.source.subagent) return true;
  return Boolean(
    typeof payload.session_id === "string"
    && typeof payload.id === "string"
    && payload.session_id
    && payload.id
    && payload.session_id !== payload.id
  );
}

async function readCodexMeta(file) {
  for await (const row of jsonl(file)) {
    if (row.type !== "session_meta") continue;
    const payload = object(row.payload) ?? {};
    return {
      cwd: typeof payload.cwd === "string" ? payload.cwd : null,
      subagent: isCodexSubagentMeta(payload),
    };
  }
  return { cwd: null, subagent: false };
}

function stripAgyUserRequest(text) {
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
  if (match) return stripInjectedContext(match[1]);
  return stripInjectedContext(text);
}

export function parseAgyTurn(row) {
  if (row.sender || row.source === "subagent" || row.is_internal === true) return null;
  if (row.type === "USER_INPUT") {
    return { role: "user", text: stripAgyUserRequest(textOf(row.content ?? row.text ?? row.input)) };
  }
  if (row.type === "PLANNER_RESPONSE") {
    return { role: "assistant", text: textOf(row.content ?? row.response) };
  }
  if (row.type === "user" || row.type === "assistant") {
    return { role: row.type, text: textOf(row.content ?? row.text) };
  }
  // SYSTEM_MESSAGE entries are Antigravity subagent messages, not this chat's turns.
  return null;
}

async function readAgy(file, retain) {
  const collector = makeTurnCollector(retain);
  let title = null;
  let cwd = null;
  let updatedAt = null;
  for await (const row of jsonl(file)) {
    if (!title) title = row.title ?? row.custom_title ?? row.customTitle ?? null;
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    const rowUpdatedAt = timestamp(row.updated_at ?? row.created_at ?? row.timestamp);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt ?? 0, rowUpdatedAt);
    const turn = parseAgyTurn(row);
    if (turn) collector.add(turn.role, turn.text);
  }
  return { ...collector, title: typeof title === "string" && title.trim() ? title.trim() : null, cwd, updatedAt };
}

export function parsePiTurn(row) {
  if (row.type !== "message") return null;
  const message = object(row.message) ?? {};
  if (!["user", "assistant"].includes(message.role)) return null;
  const raw = textOf(message.content ?? row.content);
  const text = message.role === "user" ? stripInjectedContext(raw) : raw.trim();
  return text ? { role: message.role, text, key: typeof message.responseId === "string" ? `pi:${message.responseId}` : null } : null;
}

async function readPi(file, retain) {
  const collector = makeTurnCollector(retain);
  let id = null;
  let title = null;
  let cwd = null;
  let updatedAt = null;
  for await (const row of jsonl(file)) {
    if (row.type === "session") {
      if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
      if (!id && typeof row.id === "string") id = row.id;
      title ??= row.name ?? row.title ?? null;
    }
    const rowUpdatedAt = timestamp(row.timestamp);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt ?? 0, rowUpdatedAt);
    const turn = parsePiTurn(row);
    if (turn) collector.add(turn.role, turn.text, turn.key);
  }
  return {
    ...collector,
    id,
    title: typeof title === "string" && title.trim() ? title.trim() : null,
    cwd,
    updatedAt,
  };
}

async function readPiSessionMeta(file) {
  for await (const row of jsonl(file)) {
    if (row.type !== "session") continue;
    return {
      id: typeof row.id === "string" ? row.id : null,
      cwd: typeof row.cwd === "string" ? row.cwd : null,
    };
  }
  return { id: null, cwd: null };
}

export function parseMyFlickerTurn(row) {
  if (row.type !== "message" || !["user", "assistant"].includes(row.role)
    || row.isMeta === true || row.isCompactSummary === true) return null;
  const raw = typeof row.text === "string" ? row.text : textOf(row.content);
  const text = row.role === "user" ? stripInjectedContext(raw) : raw.trim();
  if (!text) return null;
  const id = row.messageId ?? row.uuid ?? row.id;
  return { role: row.role, text, key: typeof id === "string" ? `myflicker:${id}` : null };
}

async function readMyFlicker(file, retain) {
  const collector = makeTurnCollector(retain);
  let title = null;
  let cwd = null;
  let updatedAt = null;
  for await (const row of jsonl(file)) {
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    const generatedTitle = object(row.meta)?.generatedTitle;
    if (row.type === "custom-title" && typeof generatedTitle === "string" && generatedTitle.trim()) title = generatedTitle.trim();
    else if (!title) title = row.title ?? row.customTitle ?? row.custom_title ?? null;
    const rowUpdatedAt = timestamp(row.timestamp ?? row.occurredAt);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt ?? 0, rowUpdatedAt);
    const turn = parseMyFlickerTurn(row);
    if (turn) collector.add(turn.role, turn.text, turn.key);
  }
  return {
    ...collector,
    title: typeof title === "string" && title.trim() ? title.trim() : null,
    cwd,
    updatedAt,
  };
}

async function statUpdatedAt(file) {
  try { return (await fs.stat(file)).mtimeMs; } catch { return 0; }
}

async function defaultRunCommand(command, args, options = {}) {
  try {
    const result = await execFile(command, args, {
      encoding: "utf8",
      timeout: options.timeout ?? 2500,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      ...(options.env ? { env: options.env } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : String(error?.message ?? error ?? ""),
    };
  }
}

function parseAgyList(stdout) {
  const rows = new Map();
  const pattern = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+.+?\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?:\s+(?:idle|active))?\s+(.+)$/i;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const match = pattern.exec(line.trim());
    if (!match) continue;
    rows.set(match[1], { updatedAt: timestamp(`${match[2]}T${match[3]}:00`), title: match[4].trim() });
  }
  return rows;
}

async function listClaude(cwd, projectsRoot, provider = "claude") {
  const projectDir = path.join(projectsRoot, encodeClaudeProject(cwd));
  let entries;
  try { entries = await fs.readdir(projectDir, { withFileTypes: true }); } catch { return []; }
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith("agent-")) continue;
    const sessionRef = path.join(projectDir, entry.name);
    const data = await readClaude(sessionRef, 0);
    if (!data.cwd || !await sameCwd(data.cwd, cwd)) continue;
    const updatedAt = await statUpdatedAt(sessionRef);
    const id = entry.name.slice(0, -".jsonl".length);
    sessions.push({
      id,
      provider,
      cwd,
      title: data.title,
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt,
      messageCount: data.messageCount,
      sessionRef,
    });
  }
  return sessions;
}

async function readCodexIndex(codexRoot) {
  const file = path.join(codexRoot, "session_index.jsonl");
  let buffer;
  try { buffer = await fs.readFile(file); } catch { return new Map(); }
  if (buffer.length > MAX_INDEX_BYTES) {
    buffer = buffer.subarray(buffer.length - MAX_INDEX_BYTES);
    const newline = buffer.indexOf(0x0a);
    if (newline >= 0) buffer = buffer.subarray(newline + 1);
  }
  const index = new Map();
  for (const line of buffer.toString("utf8").split(/\r?\n/)) {
    const row = object(json(line));
    if (typeof row?.id !== "string") continue;
    const updatedAt = timestamp(row.updated_at ?? row.updatedAt);
    const title = row.title ?? row.thread_name ?? row.name ?? null;
    const previous = index.get(row.id);
    if (!previous || updatedAt != null && (previous.updatedAt == null || updatedAt > previous.updatedAt)) {
      index.set(row.id, { updatedAt, title: typeof title === "string" && title.trim() ? title.trim() : null });
    }
  }
  return index;
}

async function findCodexRollouts(root) {
  const files = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) files.push(file);
    }
  }
  return files;
}

function codexIdFromPath(file) {
  return /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1] ?? null;
}

async function listCodex(cwd, sessionsRoot, provider = "codex") {
  const codexRoot = path.dirname(sessionsRoot);
  const [index, files] = await Promise.all([readCodexIndex(codexRoot), findCodexRollouts(sessionsRoot)]);
  const sessions = [];
  for (const sessionRef of files) {
    const id = codexIdFromPath(sessionRef);
    if (!id) continue;
    const meta = await readCodexMeta(sessionRef);
    if (meta.subagent || !meta.cwd || !await sameCwd(meta.cwd, cwd)) continue;
    const data = await readCodex(sessionRef, 0);
    const indexed = index.get(id);
    const mtime = await statUpdatedAt(sessionRef);
    sessions.push({
      id,
      provider,
      cwd,
      title: data.title ?? indexed?.title ?? null,
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt: Math.max(indexed?.updatedAt ?? 0, mtime),
      messageCount: data.messageCount,
      sessionRef,
    });
  }
  return sessions;
}

async function geminiProfiles(geminiRoot) {
  const profiles = [geminiRoot];
  try {
    for (const entry of await fs.readdir(geminiRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) profiles.push(path.join(geminiRoot, entry.name));
    }
  } catch {}
  return profiles;
}

async function readAgyCache(profileRoot) {
  let parsed;
  try { parsed = json(await fs.readFile(path.join(profileRoot, "cache", "last_conversations.json"), "utf8")); } catch { return []; }
  if (!object(parsed)) return [];
  return Object.entries(parsed).flatMap(([cwd, value]) => {
    const id = typeof value === "string" ? value : value?.conversationId ?? value?.sessionId ?? value?.id;
    return typeof id === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(id) ? [{ cwd, id }] : [];
  });
}

async function readAgyHistory(profileRoot, cwd) {
  const file = path.join(profileRoot, "history.jsonl");
  const workspaceCache = new Map();
  const sessions = new Map();
  for await (const row of jsonl(file)) {
    const id = row.conversationId;
    const workspace = row.workspace;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(id) || typeof workspace !== "string") continue;
    let normalized = workspaceCache.get(workspace);
    if (normalized === undefined) {
      normalized = await normalizeCwd(workspace);
      workspaceCache.set(workspace, normalized);
    }
    if (!normalized || normalized !== cwd) continue;
    const updatedAt = timestamp(row.timestamp);
    const previous = sessions.get(id);
    if (!previous || updatedAt != null && (previous.updatedAt == null || updatedAt > previous.updatedAt)) {
      sessions.set(id, {
        id,
        title: typeof row.display === "string" && row.display.trim() ? row.display.trim() : previous?.title ?? null,
        updatedAt,
      });
    }
  }
  return sessions;
}

function readVarint(buffer, start) {
  let value = 0n;
  let shift = 0n;
  let offset = start;
  for (; offset < buffer.length && shift <= 63n; offset++, shift += 7n) {
    const byte = buffer[offset];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, offset: offset + 1 };
  }
  return null;
}

function protobufFields(input) {
  const buffer = Buffer.from(input ?? []);
  const fields = [];
  for (let offset = 0; offset < buffer.length;) {
    const key = readVarint(buffer, offset);
    if (!key || key.value === 0n) break;
    offset = key.offset;
    const number = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (!number) break;
    if (wire === 0) {
      const value = readVarint(buffer, offset);
      if (!value) break;
      fields.push({ number, wire, value: value.value });
      offset = value.offset;
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length)) break;
      offset = length.offset;
      const end = offset + Number(length.value);
      if (end > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, end) });
      offset = end;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, offset + 4) });
      offset += 4;
    } else break;
  }
  return fields;
}

export function extractAgyWorkspacePaths(metadataBlob) {
  const paths = new Set();
  for (const outer of protobufFields(metadataBlob)) {
    if (outer.number !== 1 || outer.wire !== 2) continue;
    for (const inner of protobufFields(outer.value)) {
      if (![1, 2].includes(inner.number) || inner.wire !== 2) continue;
      const uri = Buffer.from(inner.value).toString("utf8");
      if (!uri.startsWith("file://")) continue;
      try { paths.add(fileURLToPath(uri)); } catch {}
    }
  }
  return [...paths];
}

function protobufStringsAt(message, fieldPath) {
  let values = [Buffer.from(message ?? [])];
  for (const number of fieldPath) {
    values = values.flatMap((value) => protobufFields(value)
      .filter((field) => field.number === number && field.wire === 2 && Buffer.isBuffer(field.value))
      .map((field) => field.value));
  }
  return values.flatMap((value) => {
    const text = value.toString("utf8");
    if (text.includes("\uFFFD") || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) return [];
    return text.trim() ? [text] : [];
  });
}

function parseAgyDatabaseStep(row) {
  const payload = row.step_payload;
  if (row.step_type === 14) {
    const text = protobufStringsAt(payload, [19, 2])[0]
      ?? protobufStringsAt(payload, [19, 3, 1])[0];
    return text ? { role: "user", text: stripAgyUserRequest(text) } : null;
  }
  if (row.step_type === 15) {
    const text = protobufStringsAt(payload, [20, 1])[0];
    return text ? { role: "assistant", text } : null;
  }
  return null;
}

let databaseSyncPromise;
async function databaseSyncClass() {
  if (!databaseSyncPromise) {
    databaseSyncPromise = import("node:sqlite").then((module) => module.DatabaseSync).catch(() => null);
  }
  return databaseSyncPromise;
}

async function agyDatabaseWorkspacePaths(DatabaseSync, file) {
  let database;
  try {
    const uri = pathToFileURL(file);
    uri.searchParams.set("immutable", "1");
    database = new DatabaseSync(uri, { readOnly: true });
    const rows = database.prepare("SELECT data FROM trajectory_metadata_blob").all();
    return rows.flatMap((row) => extractAgyWorkspacePaths(row.data));
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

async function conversationDatabaseIds(profileRoot) {
  let entries;
  try { entries = await fs.readdir(path.join(profileRoot, "conversations"), { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".db") && /^[A-Za-z0-9_-]{16,128}\.db$/.test(entry.name))
    .map((entry) => entry.name.slice(0, -3));
}

async function brainSessionIds(profileRoot) {
  let entries;
  try { entries = await fs.readdir(path.join(profileRoot, "brain"), { withFileTypes: true }); } catch { return new Set(); }
  return new Set(entries.filter((entry) => entry.isDirectory() && /^[A-Za-z0-9_-]{16,128}$/.test(entry.name)).map((entry) => entry.name));
}

function agyTranscriptPath(profileRoot, id) {
  const base = path.join(profileRoot, "brain", id, ".system_generated", "logs");
  return [path.join(base, "transcript_full.jsonl"), path.join(base, "transcript.jsonl")];
}

async function listAgy(cwd, geminiRoot, {
  runCommand = defaultRunCommand,
  provider = "agy",
  command = "agy",
  env = process.env,
} = {}) {
  const sessions = [];
  const candidates = new Map();
  const profiles = await geminiProfiles(geminiRoot);
  const DatabaseSync = await databaseSyncClass();
  const brainIds = new Map();
  for (const profileRoot of profiles) {
    brainIds.set(profileRoot, await brainSessionIds(profileRoot));
    for (const entry of await readAgyCache(profileRoot)) {
      if (await sameCwd(entry.cwd, cwd)) candidates.set(`${profileRoot}:${entry.id}`, { profileRoot, id: entry.id, title: null, firstMessage: null, updatedAt: null });
    }
    for (const [id, history] of await readAgyHistory(profileRoot, cwd)) {
      const key = `${profileRoot}:${id}`;
      const previous = candidates.get(key);
      candidates.set(key, {
        profileRoot,
        id,
        title: history.title ?? previous?.title ?? null,
        firstMessage: history.title ?? previous?.firstMessage ?? null,
        updatedAt: Math.max(history.updatedAt ?? 0, previous?.updatedAt ?? 0) || null,
      });
    }
    for (const id of await conversationDatabaseIds(profileRoot)) {
      const sessionRef = path.join(profileRoot, "conversations", `${id}.db`);
      if (DatabaseSync) {
        const paths = await agyDatabaseWorkspacePaths(DatabaseSync, sessionRef);
        let matches = false;
        for (const workspace of paths) {
          if (await sameCwd(workspace, cwd)) { matches = true; break; }
        }
        if (matches) {
          const key = `${profileRoot}:${id}`;
          if (!candidates.has(key)) candidates.set(key, { profileRoot, id, title: null, firstMessage: null, updatedAt: null });
        }
      }
    }
  }
  const cliRows = candidates.size
    ? parseAgyList((await runCommand(command, ["conversations", "list", "--sort", "age", "--limit", "0"], {
      cwd,
      timeout: 2500,
      ...(env === process.env ? {} : { env }),
    }))?.stdout)
    : new Map();
  for (const { profileRoot, id, title: knownTitle, firstMessage: knownFirstMessage, updatedAt: knownUpdatedAt } of candidates.values()) {
    const sessionRef = path.join(profileRoot, "conversations", `${id}.db`);
    const [fullTranscript, transcript] = agyTranscriptPath(profileRoot, id);
    const transcriptRef = await fs.stat(fullTranscript).then(() => fullTranscript, () => transcript);
    const [dbStat, transcriptStat] = await Promise.all([
      fs.stat(sessionRef).catch(() => null),
      brainIds.get(profileRoot)?.has(id) ? fs.stat(transcriptRef).catch(() => null) : null,
    ]);
    if (!dbStat || !dbStat.isFile()) continue;
    const data = transcriptStat?.isFile() ? await readAgy(transcriptRef, 0) : null;
    const cli = cliRows.get(id);
    sessions.push({
      id,
      provider,
      cwd,
      title: data?.title ?? cli?.title ?? knownTitle ?? null,
      firstMessage: trimText(data?.firstMessage || knownFirstMessage || cli?.title || "", MAX_FIRST_MESSAGE),
      updatedAt: Math.max(dbStat.mtimeMs, transcriptStat?.mtimeMs ?? 0, data?.updatedAt ?? 0, knownUpdatedAt ?? 0, cli?.updatedAt ?? 0),
      messageCount: data?.messageCount ?? null,
      sessionRef,
    });
  }
  return sessions;
}

async function findPiSessions(sessionsRoot) {
  let directories;
  try { directories = await fs.readdir(sessionsRoot, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const directory of directories) {
    if (!directory.isDirectory() || !directory.name.startsWith("--") || !directory.name.endsWith("--")) continue;
    let entries;
    try { entries = await fs.readdir(path.join(sessionsRoot, directory.name), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path.join(sessionsRoot, directory.name, entry.name));
    }
  }
  return files;
}

async function listPi(cwd, sessionsRoot, provider = "pi") {
  const sessions = [];
  for (const sessionRef of await findPiSessions(sessionsRoot)) {
    const metadata = await readPiSessionMeta(sessionRef);
    if (!metadata.cwd || !await sameCwd(metadata.cwd, cwd)) continue;
    const data = await readPi(sessionRef, 0);
    if (!data.cwd || !await sameCwd(data.cwd, cwd)) continue;
    const id = data.id ?? metadata.id ?? path.basename(sessionRef, ".jsonl");
    sessions.push({
      id,
      provider,
      cwd,
      title: data.title ?? (trimText(data.firstMessage, MAX_FIRST_MESSAGE) || null),
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt: await statUpdatedAt(sessionRef),
      messageCount: data.messageCount,
      sessionRef,
    });
  }
  return sessions;
}

async function myflickerLockCwd(sessionRef) {
  const stem = path.basename(sessionRef, ".jsonl");
  for (const lockPath of [path.join(path.dirname(sessionRef), `${stem}.lock`), `${sessionRef}.lock`]) {
    try {
      const lock = object(json(await fs.readFile(lockPath, "utf8")));
      if (typeof lock?.cwd === "string" && lock.cwd.trim()) return lock.cwd;
    } catch {}
  }
  return null;
}

async function listMyFlicker(cwd, requestedCwd, provider, { projectsRoots, paths }) {
  const projectDirs = new Set();
  for (const projectsRoot of projectsRoots) {
    for (const value of [cwd, requestedCwd]) {
      if (typeof value === "string" && value) projectDirs.add(path.join(projectsRoot, paths.myflickerProjectSlug(value)));
    }
  }
  const sessions = new Map();
  for (const projectDir of projectDirs) {
    let entries;
    try { entries = await fs.readdir(projectDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const sessionRef = path.join(projectDir, entry.name);
      const [data, lockCwd] = await Promise.all([readMyFlicker(sessionRef, 0), myflickerLockCwd(sessionRef)]);
      if (data.cwd && !await sameCwd(data.cwd, cwd)) continue;
      if (lockCwd && !await sameCwd(lockCwd, cwd)) continue;
      const id = entry.name.slice(0, -".jsonl".length);
      if (sessions.has(id)) continue;
      const firstMessage = trimText(data.firstMessage, MAX_FIRST_MESSAGE);
      sessions.set(id, {
        id,
        provider,
        cwd,
        title: data.title ?? (firstMessage || null),
        firstMessage,
        updatedAt: Math.max(await statUpdatedAt(sessionRef), data.updatedAt ?? 0),
        messageCount: data.messageCount,
        sessionRef,
      });
    }
  }
  return [...sessions.values()];
}

function isEmptySession(session) {
  return !session.title && !session.firstMessage && session.messageCount === 0;
}

function sessionMatchesQuery(session, query) {
  if (!query) return true;
  const needle = query.toLocaleLowerCase();
  return [session.id, session.provider, session.cwd, session.title, session.firstMessage, session.sessionRef]
    .some((value) => String(value ?? "").toLocaleLowerCase().includes(needle));
}

export async function listSessions({ cwd, provider = "all", limit = 50, query = "", home = os.homedir(), env = process.env, runCommand = defaultRunCommand, appHome = defaultAppHome(), registryContext = null } = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) throw new Error("list requires --cwd DIR");
  const normalizedCwd = await normalizeCwd(cwd);
  const kind = normalizeProvider(provider);
  const max = Number(limit);
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("--limit must be a positive integer");
  const context = registryContext ?? await providerContext(appHome);
  const records = historyProviders(context.providers);
  const selected = kind === "all" ? records : records.filter((record) => record.id === kind);
  if (!selected.length) throw new Error(`unsupported provider: ${provider}`);
  const results = await Promise.all(selected.map(async (record) => {
    const roots = historyRoots(record, { home, env, paths: context.paths });
    const root = roots[0];
    const driver = record.history.driver;
    if (driver === "claude-jsonl") return listClaude(normalizedCwd, root, record.id);
    if (driver === "codex-jsonl") return listCodex(normalizedCwd, root, record.id);
    if (driver === "agy-jsonl") {
      const command = typeof record.commandEnv === "string" && env[record.commandEnv] ? env[record.commandEnv] : record.command;
      return listAgy(normalizedCwd, root, { runCommand, provider: record.id, command, env });
    }
    if (driver === "pi-jsonl") return listPi(normalizedCwd, root, record.id);
    if (driver === "myflicker-jsonl") {
      return listMyFlicker(normalizedCwd, cwd, record.id, {
        projectsRoots: roots,
        paths: context.paths,
      });
    }
    return [];
  }));
  return results.flat()
    .filter((session) => !isEmptySession(session))
    .filter((session) => sessionMatchesQuery(session, String(query ?? "").trim()))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.provider.localeCompare(b.provider) || a.sessionRef.localeCompare(b.sessionRef))
    .slice(0, max);
}

export function historyProviderChoices(providers) {
  return historyProviders(providers).map((provider) => ({
    id: provider.id,
    label: provider.label || provider.id,
    icon: typeof provider.icon === "string" && provider.icon.trim() ? provider.icon : null,
    tint: provider.tint !== false,
  }));
}

async function agyPreviewPath(ref, home, env, configuredRoot = null) {
  const id = path.basename(String(ref)).replace(/\.db$/i, "");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) return null;
  const geminiRoot = configuredRoot ?? path.resolve(env.GEMINI_HOME || path.join(home, ".gemini"));
  const profiles = await geminiProfiles(geminiRoot);
  for (const profileRoot of profiles) {
    const [fullTranscript, transcript] = agyTranscriptPath(profileRoot, id);
    for (const file of [fullTranscript, transcript]) {
      try {
        if ((await fs.stat(file)).isFile()) return { transcript: file, profileRoot, id };
      } catch {}
    }
  }
  for (const profileRoot of profiles) {
    const database = path.join(profileRoot, "conversations", `${id}.db`);
    try {
      if ((await fs.stat(database)).isFile()) return { database, profileRoot, id };
    } catch {}
  }
  return null;
}

async function readAgyHistoryDisplay(profileRoot, id) {
  for await (const row of jsonl(path.join(profileRoot, "history.jsonl"))) {
    if (row.conversationId !== id || typeof row.display !== "string" || !row.display.trim()) continue;
    return row.display.trim();
  }
  return null;
}

async function readAgyDatabase(file, retain, historyDisplay = null) {
  const collector = makeTurnCollector(retain);
  const DatabaseSync = await databaseSyncClass();
  let database;
  try {
    if (DatabaseSync) {
      const uri = pathToFileURL(file);
      uri.searchParams.set("immutable", "1");
      database = new DatabaseSync(uri, { readOnly: true });
      const rows = database.prepare("SELECT step_type, step_payload FROM steps ORDER BY idx").all();
      for (const row of rows) {
        const turn = parseAgyDatabaseStep(row);
        if (turn) collector.add(turn.role, turn.text);
      }
    }
  } catch {
    // Older or incomplete databases may not have readable step records.
  } finally {
    database?.close();
  }

  if (retain > 0 && historyDisplay && !collector.firstMessage && collector.turns.length < retain) {
    collector.turns.unshift({ role: "user", text: historyDisplay, key: null });
  }
  return collector;
}

export async function previewSession({ provider, ref, turns = 8, home = os.homedir(), env = process.env, appHome = defaultAppHome(), registryContext = null } = {}) {
  const kind = normalizeProvider(provider);
  if (typeof ref !== "string" || !ref) throw new Error("preview requires --ref REF");
  const count = Number(turns);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("--turns must be a non-negative integer");
  const context = registryContext ?? await providerContext(appHome);
  const record = historyProviders(context.providers).find((item) => item.id === kind);
  if (!record) throw new Error(`preview requires a provider with a supported history driver: ${kind}`);
  const driver = record.history.driver;
  let transcript = ref;
  let agySource = null;
  if (driver === "agy-jsonl") {
    agySource = await agyPreviewPath(ref, home, env, historyRoot(record, { home, env }));
    transcript = agySource?.transcript ?? null;
  }
  let visible = [];
  if (transcript) {
    let data = null;
    if (driver === "claude-jsonl") data = await readClaude(transcript, count);
    else if (driver === "codex-jsonl") data = await readCodex(transcript, count);
    else if (driver === "agy-jsonl") data = await readAgy(transcript, count);
    else if (driver === "pi-jsonl") data = await readPi(transcript, count);
    else if (driver === "myflicker-jsonl") data = await readMyFlicker(transcript, count);
    visible = data.turns.map((turn) => ({ role: turn.role, text: trimText(turn.text, MAX_PREVIEW_TEXT) }));
  } else if (driver === "agy-jsonl" && agySource?.database) {
    const historyDisplay = await readAgyHistoryDisplay(agySource.profileRoot, agySource.id);
    const data = await readAgyDatabase(agySource.database, count, historyDisplay);
    visible = data.turns.map((turn) => ({ role: turn.role, text: trimText(turn.text, MAX_PREVIEW_TEXT) }));
  }
  return { provider: kind, ref, turns: visible };
}

export function buildHistoryCommand(subcommand, args = [], { node = process.execPath, script = fileURLToPath(import.meta.url) } = {}) {
  return { command: node, args: [script, subcommand, ...args.map(String)] };
}

function parseFlags(args) {
  const flags = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!flag.startsWith("--")) throw new Error(`unexpected argument: ${flag}`);
    if (flag === "--include-providers") {
      flags.set("include-providers", true);
      continue;
    }
    const value = args[index + 1];
    if (value == null || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    flags.set(flag.slice(2), value);
    index++;
  }
  return flags;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "list" && command !== "preview") throw new Error("usage: history-cli.mjs list --cwd DIR [--provider all|claude|codex|agy|pi|myflicker] [--limit 50] [--query WORD] [--include-providers] | preview --provider P --ref REF [--turns 8]");
  const flags = parseFlags(rest);
  let result;
  const appHome = flags.get("app-home") ?? defaultAppHome();
  if (command === "list") {
    const registryContext = await providerContext(appHome);
    const sessions = await listSessions({
      cwd: flags.get("cwd"),
      provider: flags.get("provider") ?? "all",
      limit: flags.get("limit") ?? 50,
      query: flags.get("query") ?? "",
      appHome,
      registryContext,
    });
    result = flags.has("include-providers")
      ? { sessions, providers: historyProviderChoices(registryContext.providers) }
      : sessions;
  } else {
    result = await previewSession({
      provider: flags.get("provider"),
      ref: flags.get("ref"),
      turns: flags.get("turns") ?? 8,
      appHome,
    });
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`history-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}


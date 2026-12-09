#!/usr/bin/env node

import { execFile as nodeExecFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { contextTerminals, supportedProviderForTerminal } from "./context.js";
import { getProviderModelMetadata, parseClaudeContextOutput, parseTranscriptLine } from "./context-transcript.mjs";

export { getProviderModelMetadata, parseClaudeContextOutput, parseTranscriptLine };

const execFile = promisify(nodeExecFile);
const CACHE_VERSION = 1;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;

async function defaultRunCommand(command, args) {
  try {
    const result = await execFile(command, args, { encoding: "utf8", timeout: 2500, maxBuffer: 256 * 1024 });
    return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : String(error?.message ?? error ?? ""),
    };
  }
}

async function command(runner, name, args) {
  try { return await runner(name, args); } catch { return { code: 1, stdout: "", stderr: "" }; }
}

function json(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function readJson(file) {
  try { return json(await fs.readFile(file, "utf8")); } catch { return null; }
}

function parseSkip(value) {
  const values = Array.isArray(value) ? value : [value];
  return new Set(values.flatMap((part) => String(part ?? "").split(",")).map((item) => item.trim()).filter(Boolean));
}

function localLiveTerminals(data) {
  return contextTerminals(Array.isArray(data) ? data : data?.terminals ?? []);
}

function pidsFrom(info) {
  return [...new Set([info?.foreground?.pid, info?.pid].map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
}

function safePath(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  return target === base || target.startsWith(base + path.sep) ? target : null;
}

async function realPath(value) {
  if (typeof value !== "string" || !value) return null;
  try { return await fs.realpath(value); } catch { return path.resolve(value); }
}

async function statFile(file) {
  try { const stat = await fs.stat(file); return stat.isFile() ? stat : null; } catch { return null; }
}

function encodeClaudeProject(cwd) {
  let encoded = cwd.replace(/[^A-Za-z0-9]/g, "-");
  if (encoded.length > 200) encoded = `${encoded.slice(0, 200)}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`;
  return encoded;
}

async function findClaudeTranscript(info, pids, configRoot) {
  for (const pid of pids) {
    const holder = await readJson(path.join(configRoot, "sessions", `${pid}.json`));
    if (typeof holder?.sessionId !== "string" || !holder.sessionId) continue;
    const rawCwd = holder.cwd || info?.foreground?.cwd || info?.cwd;
    const canonicalCwd = await realPath(rawCwd);
    for (const cwd of new Set([rawCwd, canonicalCwd].filter(Boolean))) {
      const root = path.join(configRoot, "projects", encodeClaudeProject(cwd));
      const file = safePath(root, `${holder.sessionId}.jsonl`);
      if (file && await statFile(file)) return { file, profileRoot: configRoot };
    }
  }
  return null;
}

async function openFileNames(pids, runner) {
  if (!pids.length) return [];
  const result = await command(runner, "lsof", ["-Fn", "-p", pids.join(",")]);
  return result.code === 0
    ? String(result.stdout ?? "").split(/\r?\n/).filter((line) => line.startsWith("n")).map((line) => line.slice(1))
    : [];
}

function codexRollout(names, codexRoot) {
  const prefix = path.resolve(codexRoot) + path.sep;
  return names.find((name) => name.startsWith(prefix) && /(?:^|\/)rollout-[^/]+\.jsonl$/.test(name)) ?? null;
}

function antigravityDatabase(names, geminiRoot) {
  const prefix = path.resolve(geminiRoot) + path.sep;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const marker = `${path.sep}conversations${path.sep}`;
    const index = name.lastIndexOf(marker);
    const id = index >= 0 ? /^([0-9a-f-]{16,})\.db$/i.exec(name.slice(index + marker.length))?.[1] : null;
    if (id) return { id, profileRoot: name.slice(0, index) };
  }
  return null;
}

function antigravityTranscript(profileRoot, id) {
  const file = safePath(profileRoot, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  return file ? { file, profileRoot } : null;
}

function codexHome(home, env) {
  return path.resolve(env?.CODEX_HOME || path.join(home, ".codex"));
}

function codexIdTime(id) {
  const hex = String(id ?? "").replace(/-/g, "");
  if (!/^[0-9a-f]{12,}$/i.test(hex)) return null;
  const value = Number.parseInt(hex.slice(0, 12), 16);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function dateFolder(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;
  return `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(date.getUTCDate()).padStart(2, "0")}`;
}

function foldersNear(...times) {
  const folders = new Set();
  for (const ms of times) {
    const folder = dateFolder(ms);
    if (!folder) continue;
    const date = new Date(`${folder.replaceAll("/", "-")}T12:00:00Z`);
    for (const delta of [-1, 0, 1]) {
      const nearby = dateFolder(date.getTime() + delta * 86400000);
      if (nearby) folders.add(nearby);
    }
  }
  return [...folders];
}

async function readCodexIndex(codexRoot) {
  const file = path.join(codexRoot, "session_index.jsonl");
  let handle;
  try {
    handle = await fs.open(file, "r");
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - MAX_INDEX_BYTES);
    const buffer = Buffer.alloc(stat.size - start);
    if (buffer.length) await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString("utf8");
    if (start > 0) text = text.slice(Math.max(0, text.indexOf("\n") + 1));
    return text.split("\n").flatMap((line) => {
      const item = json(line);
      const updatedAt = Date.parse(item?.updated_at ?? "");
      return typeof item?.id === "string" && Number.isFinite(updatedAt) ? [{ id: item.id, updatedAt }] : [];
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch { return []; }
  finally { await handle?.close().catch(() => {}); }
}

async function codexSessionCwd(file) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const size = (await handle.stat()).size;
    let offset = 0;
    let pending = Buffer.alloc(0);
    while (offset < size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      const data = pending.length ? Buffer.concat([pending, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      let start = 0;
      for (let newline = data.indexOf(0x0a); newline >= 0; newline = data.indexOf(0x0a, start)) {
        const event = json(data.subarray(start, newline).toString("utf8"));
        if (event?.type === "session_meta" && typeof event.payload?.cwd === "string") return event.payload.cwd;
        start = newline + 1;
      }
      pending = data.subarray(start);
    }
  } catch {}
  finally { await handle?.close().catch(() => {}); }
  return null;
}

async function codexFallbacks(codexRoot, contexts) {
  const byCwd = new Map();
  for (const context of contexts.filter((item) => item.provider === "codex")) {
    const cwd = await realPath(context.info?.foreground?.cwd || context.info?.cwd || context.terminal.cwd);
    if (!cwd) continue;
    if (!byCwd.has(cwd)) byCwd.set(cwd, []);
    byCwd.get(cwd).push(context);
  }
  const pending = [...byCwd].filter(([, sameCwd]) => sameCwd.length === 1 && !sameCwd[0].transcript);
  if (!pending.length) return new Map();

  const entries = await readCodexIndex(codexRoot);
  const sessionsRoot = path.join(codexRoot, "sessions");
  const result = new Map();
  const directories = new Map();
  const claimed = new Set(contexts.filter((item) => item.provider === "codex" && item.transcript).map((item) => item.transcript.file));

  for (const [cwd, [context]] of pending) {
    let match = null;
    for (const entry of entries) {
      const dates = foldersNear(codexIdTime(entry.id) ?? entry.updatedAt, entry.updatedAt);
      for (const date of dates) {
        const directory = safePath(sessionsRoot, ...date.split("/"));
        if (!directory) continue;
        let files = directories.get(directory);
        if (!files) {
          try { files = await fs.readdir(directory); } catch { files = []; }
          directories.set(directory, files);
        }
        const suffix = `-${entry.id}.jsonl`;
        const name = files.find((candidate) => candidate.startsWith("rollout-") && candidate.endsWith(suffix));
        if (!name) continue;
        const file = path.join(directory, name);
        if (claimed.has(file)) continue;
        if (!await statFile(file) || await realPath(await codexSessionCwd(file)) !== cwd) continue;
        match = file;
        break;
      }
      if (match) break;
    }
    if (match) {
      result.set(context.terminal.address, { file: match, profileRoot: codexRoot });
      claimed.add(match);
    }
  }
  return result;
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

async function cachedAntigravityId(profileRoot, cwd) {
  const map = await readJson(path.join(profileRoot, "cache", "last_conversations.json"));
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const target = await realPath(cwd);
  for (const [key, id] of Object.entries(map)) {
    if (typeof id === "string" && await realPath(key) === target) return id;
  }
  return null;
}

async function antigravityFallbacks(geminiRoot, contexts) {
  const byCwd = new Map();
  for (const context of contexts.filter((item) => item.provider === "antigravity")) {
    const cwd = await realPath(context.info?.foreground?.cwd || context.info?.cwd || context.terminal.cwd);
    if (!cwd) continue;
    if (!byCwd.has(cwd)) byCwd.set(cwd, []);
    byCwd.get(cwd).push(context);
  }
  const result = new Map();
  for (const [cwd, sameCwd] of byCwd) {
    if (sameCwd.length !== 1 || sameCwd[0].transcript) continue;
    const context = sameCwd[0];
    for (const profileRoot of await geminiProfiles(geminiRoot)) {
      const id = await cachedAntigravityId(profileRoot, cwd);
      if (!id) continue;
      const transcript = antigravityTranscript(profileRoot, id);
      if (transcript && await statFile(transcript.file)) {
        result.set(context.terminal.address, transcript);
        break;
      }
    }
  }
  return result;
}

function modelKey(value) {
  return String(value ?? "").toLowerCase().replace(/\[\s*1m\s*\]$/i, "").split("/").at(-1);
}

function mergeReading(previous, row) {
  if (!row || typeof row !== "object") return previous;
  const next = { ...(previous ?? {}) };
  if (row.model && next.model && modelKey(row.model) !== modelKey(next.model)) {
    delete next.tokens;
    delete next.contextWindow;
    delete next.contextWindowExplicit;
  }
  if (typeof row.model === "string" && row.model) next.model = row.model;
  if (typeof row.tokens === "number" && Number.isFinite(row.tokens) && row.tokens >= 0) next.tokens = row.tokens;
  if (typeof row.contextWindow === "number" && Number.isFinite(row.contextWindow) && row.contextWindow > 0) {
    const explicit = row.contextWindowExplicit === true;
    const previousExplicit = previous?.contextWindowExplicit === true;
    if (explicit || !previousExplicit && (!next.contextWindow || row.contextWindow >= next.contextWindow)) {
      next.contextWindow = row.contextWindow;
      if (explicit) next.contextWindowExplicit = true;
      else delete next.contextWindowExplicit;
    }
  }
  return Object.keys(next).length ? next : previous;
}

/** Stream complete JSONL records. The cache offset stays before any partial last line. */
export async function readTranscriptIncrementally(file, provider, files, parserOptions = {}) {
  const key = path.resolve(file);
  const cached = files[key];
  let handle;
  try {
    handle = await fs.open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const sameIdentity = cached && cached.dev === stat.dev && cached.ino === stat.ino && Number.isSafeInteger(cached.offset);
    const touchedInPlace = sameIdentity && cached.offset === stat.size && cached.mtimeMs !== stat.mtimeMs;
    const sameFile = sameIdentity && !touchedInPlace && cached.offset <= stat.size;
    const state = sameFile && cached.reading
      ? { ...cached.reading, ...(cached.contextWindowExplicit ? { contextWindowExplicit: true } : {}) }
      : null;
    let offset = sameFile ? cached.offset : 0;
    if (sameFile && offset === stat.size) return state ?? null;
    const startOffset = offset;
    let committed = offset;
    let lineChunks = [];
    const applyLine = (line) => {
      let row;
      try { row = parseTranscriptLine(provider, line, parserOptions); } catch { return; }
      if (!row) return;
      if (row.model && !row.contextWindow) {
        const metadata = getProviderModelMetadata(provider, row.model, parserOptions);
        if (metadata?.contextWindow) row = { ...row, contextWindow: metadata.contextWindow };
      }
      return row;
    };
    let reading = state;

    while (offset < stat.size) {
      const length = Math.min(READ_CHUNK_BYTES, stat.size - offset);
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await handle.read(chunk, 0, length, offset);
      if (!bytesRead) break;
      const chunkStart = offset;
      offset += bytesRead;
      let start = 0;
      for (let newline = chunk.indexOf(0x0a, start); newline >= 0; newline = chunk.indexOf(0x0a, start)) {
        const parts = [...lineChunks, chunk.subarray(start, newline)];
        const row = applyLine(Buffer.concat(parts).toString("utf8"));
        reading = mergeReading(reading, row);
        lineChunks = [];
        committed = chunkStart + newline + 1;
        start = newline + 1;
      }
      if (start < bytesRead) lineChunks.push(chunk.subarray(start, bytesRead));
    }

    if (!sameFile || committed > startOffset) {
      const storedReading = reading ? { ...reading } : null;
      const contextWindowExplicit = storedReading?.contextWindowExplicit === true;
      if (storedReading) delete storedReading.contextWindowExplicit;
      files[key] = { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, offset: committed, reading: storedReading, contextWindowExplicit, readAt: Date.now() };
    }
    return reading ?? null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function loadTuiContextState(statePath) {
  const cached = await readJson(statePath);
  return cached?.version === CACHE_VERSION && cached.files && typeof cached.files === "object" && !Array.isArray(cached.files)
    ? cached
    : { version: CACHE_VERSION, files: {} };
}

function mergeStates(current, incoming) {
  const files = { ...(current.files ?? {}) };
  for (const [key, next] of Object.entries(incoming.files ?? {})) {
    const previous = files[key];
    if (!previous || (next.readAt ?? 0) >= (previous.readAt ?? 0)) files[key] = next;
  }
  return { version: CACHE_VERSION, files };
}

/** Atomically merge and replace the cache; a lost cache entry only causes a later rescan. */
export async function writeTuiContextState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const latest = await loadTuiContextState(statePath);
    const merged = mergeStates(latest, state);
    await fs.writeFile(temporary, JSON.stringify(merged), { mode: 0o600 });
    await fs.rename(temporary, statePath);
    return true;
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

function contextReading(state) {
  const used = state?.tokens;
  const window = state?.contextWindow;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || typeof window !== "number" || !Number.isFinite(window) || window <= 0) return null;
  return { pct: Math.round(Math.min(100, used / window * 100) * 10) / 10, used, window };
}

async function parserOptions(provider, transcript, home, env) {
  if (provider === "claude") {
    const configRoot = path.resolve(env?.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
    const claudeSettings = await readJson(path.join(configRoot, "settings.json"));
    const modelCatalog = await readJson(path.join(configRoot, "cache", "model-capabilities.json"));
    return { ...(claudeSettings ? { claudeSettings } : {}), ...(modelCatalog ? { modelCatalog } : {}) };
  }
  if (provider === "codex") {
    const codexModelsCache = await readJson(path.join(codexHome(home, env), "models_cache.json"));
    return codexModelsCache ? { codexModelsCache } : {};
  }
  const antigravitySettings = await readJson(path.join(transcript.profileRoot, "settings.json")) ??
    await readJson(path.join(home, ".gemini", "settings.json"));
  return antigravitySettings ? { antigravitySettings } : {};
}

/** Find the live TUI transcript for each unskipped local agent and return only usage readings. */
export async function collectTuiReadings({
  skip = [],
  home = os.homedir(),
  statePath = path.join(home, ".cache", "herdr-quartz", "tui-context-state.json"),
  env = process.env,
  runCommand: runner = defaultRunCommand,
} = {}) {
  const list = await command(runner, "hc", ["ls", "--json"]);
  if (list.code !== 0) return { readings: {} };
  const skipped = parseSkip(skip);
  const terminals = localLiveTerminals(json(list.stdout)).filter((terminal) => !skipped.has(terminal.address));
  if (!terminals.length) return { readings: {} };

  const homePath = path.resolve(home);
  const claudeRoot = path.resolve(env?.CLAUDE_CONFIG_DIR || path.join(homePath, ".claude"));
  const codexRoot = codexHome(homePath, env);
  const geminiRoot = path.join(homePath, ".gemini");
  const contexts = [];
  for (const terminal of terminals) {
    const provider = supportedProviderForTerminal(terminal);
    const result = await command(runner, "hc", ["get", terminal.address, "--json"]);
    const info = result.code === 0 ? json(result.stdout) : null;
    if (!info) continue;
    const pids = pidsFrom(info);
    let transcript = null;
    if (provider === "claude") {
      transcript = await findClaudeTranscript(info, pids, claudeRoot);
    } else {
      const names = await openFileNames(pids, runner);
      if (provider === "codex") {
        const file = codexRollout(names, codexRoot);
        if (file) transcript = { file, profileRoot: codexRoot };
      } else {
        const opened = antigravityDatabase(names, geminiRoot);
        if (opened) transcript = antigravityTranscript(opened.profileRoot, opened.id);
      }
    }
    contexts.push({ terminal, provider, info, transcript });
  }

  const unresolvedCodex = contexts.some((item) => item.provider === "codex" && !item.transcript);
  if (unresolvedCodex) {
    const fallbacks = await codexFallbacks(codexRoot, contexts);
    for (const context of contexts) if (context.provider === "codex" && !context.transcript) context.transcript = fallbacks.get(context.terminal.address) ?? null;
  }
  const unresolvedAgy = contexts.some((item) => item.provider === "antigravity" && !item.transcript);
  if (unresolvedAgy) {
    const fallbacks = await antigravityFallbacks(geminiRoot, contexts);
    for (const context of contexts) if (context.provider === "antigravity" && !context.transcript) context.transcript = fallbacks.get(context.terminal.address) ?? null;
  }

  const statePathResolved = path.resolve(statePath);
  const state = await loadTuiContextState(statePathResolved);
  const readings = {};
  let changed = false;
  for (const context of contexts) {
    if (!context.transcript) continue;
    const options = await parserOptions(context.provider, context.transcript, homePath, env);
    const file = path.resolve(context.transcript.file);
    const before = state.files[file];
    const parsed = await readTranscriptIncrementally(context.transcript.file, context.provider, state.files, options);
    if (state.files[file] !== before) changed = true;
    const reading = contextReading(parsed);
    if (reading) readings[context.terminal.address] = reading;
  }
  if (changed) {
    try { await writeTuiContextState(statePathResolved, state); } catch {}
  }
  return { readings };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const options = { skip: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip") options.skip.push(argv[++i] ?? "");
    else if (arg.startsWith("--skip=")) options.skip.push(arg.slice(7));
    else if (arg === "--state-path") options.statePath = argv[++i];
    else if (arg.startsWith("--state-path=")) options.statePath = arg.slice(13);
  }
  return options;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const result = await collectTuiReadings({ ...options, ...parseCliArgs(argv) });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();

#!/usr/bin/env node

import { execFile as nodeExecFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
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

function isObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

async function readJson(file) {
  try { return json(await fs.readFile(file, "utf8")); } catch { return null; }
}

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

async function providerHistoryContext(home, env) {
  const appHome = path.resolve(env?.HERDR_APP_HOME || defaultAppHome());
  const [registry, paths] = await Promise.all([
    providerModule("registry", appHome),
    providerModule("history-paths", appHome),
  ]);
  const providers = registry.loadProviderRegistry({ appHome });
  return { appHome, providers, paths };
}

function contextProviderForRecord(record) {
  const driver = record?.history?.driver;
  if (driver === "claude-jsonl") return "claude";
  if (driver === "codex-jsonl") return "codex";
  if (driver === "agy-jsonl") return "antigravity";
  if (driver === "pi-jsonl") return "pi";
  if (driver === "myflicker-jsonl") return "myflicker";
  return null;
}

function providerRoot(record, { home, env, paths }) {
  const history = record?.history;
  if (!history) return null;
  const rootDir = String(history.rootDir ?? "");
  if (path.isAbsolute(rootDir)) return path.resolve(rootDir);
  const segments = rootDir.split(/[\\/]+/).filter(Boolean);
  const override = history.envRoot && typeof env?.[history.envRoot] === "string" && env[history.envRoot]
    ? env[history.envRoot]
    : null;
  if (history.driver === "pi-jsonl") return path.resolve(override || path.join(home, ...segments));
  if (history.driver === "myflicker-jsonl") {
    return paths.myflickerProjectsRoot({ home, configHome: override || "", rootDir });
  }
  if (override && ["claude-jsonl", "codex-jsonl", "agy-jsonl"].includes(history.driver)) {
    return path.resolve(override, ...segments.slice(1));
  }
  return path.resolve(override || home, ...(override ? [] : segments));
}

function providerProfileRoot(record, options) {
  const history = record?.history;
  const root = providerRoot(record, options);
  if (!history || !root) return null;
  if (["claude-jsonl", "codex-jsonl"].includes(history.driver)) {
    const override = history.envRoot && typeof options.env?.[history.envRoot] === "string" && options.env[history.envRoot]
      ? options.env[history.envRoot]
      : null;
    return path.isAbsolute(history.rootDir)
      ? path.dirname(root)
      : path.resolve(override || options.home, ...(override ? [] : String(history.rootDir).split(/[\\/]+/).filter(Boolean).slice(0, -1)));
  }
  return root;
}

function parseSkip(value) {
  const values = Array.isArray(value) ? value : [value];
  return new Set(values.flatMap((part) => String(part ?? "").split(",")).map((item) => item.trim()).filter(Boolean));
}

function localLiveTerminals(data, providerRecords) {
  return contextTerminals(Array.isArray(data) ? data : data?.terminals ?? [], providerRecords);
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

async function findClaudeTranscript(info, pids, projectsRoot, configRoot) {
  for (const pid of pids) {
    const holder = await readJson(path.join(configRoot, "sessions", `${pid}.json`));
    if (typeof holder?.sessionId !== "string" || !holder.sessionId) continue;
    const rawCwd = holder.cwd || info?.foreground?.cwd || info?.cwd;
    const canonicalCwd = await realPath(rawCwd);
    for (const cwd of new Set([rawCwd, canonicalCwd].filter(Boolean))) {
      const projectDir = safePath(projectsRoot, encodeClaudeProject(cwd));
      const file = projectDir && safePath(projectDir, `${holder.sessionId}.jsonl`);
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

function commandTokens(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  if (typeof value !== "string") return [];
  return [...value.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g)]
    .map((match) => (match[1] ?? match[2] ?? match[3]).replace(/\\(["'\\])/g, "$1"));
}

function foregroundArgs(info, terminal) {
  const candidates = [
    info?.foreground?.argv, info?.argv, terminal?.foreground?.argv, terminal?.argv,
    info?.foreground?.command, info?.command, terminal?.foreground?.command, terminal?.command,
  ];
  const variants = candidates.map(commandTokens).filter((args) => args.length);
  return variants.find((args) => args.includes("--session") || args.some((arg) => arg.startsWith("--session="))
    || args.includes("-r") || args.includes("--resume") || args.some((arg) => arg.startsWith("--resume=")))
    ?? variants[0] ?? [];
}

function optionValue(args, name) {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) return args[index + 1] ?? null;
    if (args[index].startsWith(`${name}=`)) return args[index].slice(name.length + 1) || null;
  }
  return null;
}

function resumeId(args) {
  const index = args.indexOf("-r");
  return index >= 0 ? args[index + 1] ?? null : optionValue(args, "-r") ?? optionValue(args, "--resume");
}

function terminalCwd(info, terminal) {
  const value = info?.foreground?.cwd || info?.cwd || terminal?.foreground?.cwd || terminal?.cwd;
  return typeof value === "string" && value ? value : null;
}

async function firstJsonlObject(file) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0];
    return json(firstLine);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function piSessionCwd(file) {
  const first = await firstJsonlObject(file);
  return first?.type === "session" && typeof first.cwd === "string" ? first.cwd : null;
}

async function myflickerLock(file) {
  const stem = path.basename(file, ".jsonl");
  let result = null;
  for (const lockFile of [path.join(path.dirname(file), `${stem}.lock`), `${file}.lock`]) {
    const lock = await readJson(lockFile);
    if (lock && typeof lock === "object" && !Array.isArray(lock)) result = { ...result, ...lock };
  }
  return result;
}

async function myflickerLockCwd(file) {
  const lock = await myflickerLock(file);
  return typeof lock?.cwd === "string" && lock.cwd.trim() ? lock.cwd : null;
}

function lockMatchesPids(lock, pids) {
  const processId = Number(lock?.processId);
  return Number.isSafeInteger(processId) && processId > 0 && pids.includes(processId);
}

async function myflickerLockedTranscripts(projectDirs, cwd, pids) {
  const targetCwd = await realPath(cwd);
  const matches = [];
  for (const projectDir of projectDirs) {
    let entries;
    try { entries = await fs.readdir(projectDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(projectDir, entry.name);
      const lock = await myflickerLock(file);
      if (!lockMatchesPids(lock, pids) || typeof lock.cwd !== "string" || await realPath(lock.cwd) !== targetCwd) continue;
      matches.push(file);
    }
  }
  return matches;
}

async function matchingOpenedTranscript(names, root, cwd, kind) {
  if (!cwd) return null;
  const prefix = path.resolve(root) + path.sep;
  const targetCwd = await realPath(cwd);
  const matches = [];
  for (const name of new Set(names.map((file) => path.resolve(file)))) {
    if (!name.startsWith(prefix) || !name.endsWith(".jsonl") || !await statFile(name)) continue;
    const transcriptCwd = kind === "pi" ? await piSessionCwd(name) : await myflickerLockCwd(name);
    if (transcriptCwd && await realPath(transcriptCwd) !== targetCwd) continue;
    if (kind === "pi" && !transcriptCwd) continue;
    matches.push(name);
  }
  return matches.length === 1 ? matches[0] : null;
}

async function piTranscriptsForCwd(root, cwd) {
  let directories;
  try { directories = await fs.readdir(root, { withFileTypes: true }); } catch { return []; }
  const targetCwd = await realPath(cwd);
  const matches = [];
  for (const directory of directories) {
    if (!directory.isDirectory() || !directory.name.startsWith("--") || !directory.name.endsWith("--")) continue;
    const projectDir = safePath(root, directory.name);
    if (!projectDir) continue;
    let entries;
    try { entries = await fs.readdir(projectDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(projectDir, entry.name);
      const sessionCwd = await piSessionCwd(file);
      if (sessionCwd && await realPath(sessionCwd) === targetCwd) matches.push(file);
    }
  }
  return matches;
}

async function findPiTranscript(terminal, info, pids, root, cwd, runner, allowCwdFallback) {
  const args = foregroundArgs(info, terminal);
  const requested = optionValue(args, "--session");
  if (requested) {
    const file = path.isAbsolute(requested) ? requested : path.resolve(cwd || process.cwd(), requested);
    if (await statFile(file)) return { file, profileRoot: root };
    return null;
  }
  const names = await openFileNames(pids, runner);
  let file = await matchingOpenedTranscript(names, root, cwd, "pi");
  if (!file && allowCwdFallback) {
    const matches = await piTranscriptsForCwd(root, cwd);
    if (matches.length === 1) [file] = matches;
  }
  return file ? { file, profileRoot: root } : null;
}

async function findMyFlickerTranscript(terminal, info, pids, record, root, cwd, env, home, paths, runner) {
  if (!cwd) return null;
  const args = foregroundArgs(info, terminal);
  const id = resumeId(args);
  const history = record.history;
  const override = history.envRoot && typeof env?.[history.envRoot] === "string" && env[history.envRoot]
    ? env[history.envRoot]
    : undefined;
  const options = {
    home,
    configHome: override || "",
    rootDir: history.rootDir,
    alternateRootDirs: history.alternateRootDirs ?? [],
  };
  const projectDirs = paths.myflickerProjectDirs(cwd, options);
  if (path.isAbsolute(id ?? "") && id.endsWith(".jsonl")) {
    const file = path.resolve(id);
    if (!projectDirs.some((projectDir) => file.startsWith(path.resolve(projectDir) + path.sep)) || !await statFile(file)) return null;
    const lock = await myflickerLock(file);
    if (lock?.cwd && await realPath(lock.cwd) !== await realPath(cwd)) return null;
    return { file, profileRoot: root };
  }
  if (id) {
    if (/[\\/\0]/.test(id) || id === "." || id === "..") return null;
    const files = [];
    for (const projectDir of projectDirs) {
      const file = safePath(projectDir, `${id}.jsonl`);
      if (file && await statFile(file)) files.push(file);
    }
    const verified = [];
    for (const file of files) {
      const lockedCwd = await myflickerLockCwd(file);
      if (!lockedCwd || await realPath(lockedCwd) === await realPath(cwd)) verified.push(file);
    }
    if (verified.length === 1) return { file: verified[0], profileRoot: root };
    if (verified.length > 1) {
      const pidMatches = [];
      for (const file of verified) {
        const lock = await myflickerLock(file);
        if (lockMatchesPids(lock, pids) && typeof lock.cwd === "string" && await realPath(lock.cwd) === await realPath(cwd)) {
          pidMatches.push(file);
        }
      }
      if (pidMatches.length === 1) return { file: pidMatches[0], profileRoot: root };
      const opened = new Set((await openFileNames(pids, runner)).map((file) => path.resolve(file)));
      const active = verified.filter((file) => opened.has(file));
      if (active.length === 1) return { file: active[0], profileRoot: root };
    }
    return null;
  }
  const locked = await myflickerLockedTranscripts(projectDirs, cwd, pids);
  if (locked.length === 1) return { file: locked[0], profileRoot: root };
  const names = await openFileNames(pids, runner);
  const matches = new Set();
  for (const projectDir of projectDirs) {
    const file = await matchingOpenedTranscript(names, projectDir, cwd, "myflicker");
    if (file) matches.add(file);
  }
  return matches.size === 1 ? { file: [...matches][0], profileRoot: root } : null;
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
  } else if (Object.hasOwn(row, "contextWindow") && row.contextWindow == null && next.contextWindow == null) {
    next.contextWindow = null;
  }
  return Object.keys(next).length ? next : previous;
}

function finiteNonnegative(value) {
  if (value == null || value === "" || typeof value === "boolean") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function firstNonnegative(...values) {
  for (const value of values) {
    const parsed = finiteNonnegative(value);
    if (parsed != null) return parsed;
  }
  return null;
}

function modelId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseJsonLine(line) {
  if (isObject(line)) return line;
  if (typeof line !== "string") return null;
  try { return json(line); } catch { return null; }
}

function usageTokens(usage, provider) {
  if (!isObject(usage)) return null;
  const pi = provider === "pi";
  const input = firstNonnegative(pi ? usage.input : usage.input_tokens, pi ? usage.input_tokens : null);
  const cacheRead = firstNonnegative(pi ? usage.cacheRead : usage.cache_read_input_tokens, pi ? usage.cache_read_input_tokens : null);
  const cacheWrite = firstNonnegative(pi ? usage.cacheWrite : usage.cache_creation_input_tokens, pi ? usage.cache_creation_input_tokens : null);
  if (input == null && cacheRead == null && cacheWrite == null) return null;
  return (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
}

function explicitWindow(entry, metadata, usage) {
  return firstNonnegative(
    entry?.window, entry?.contextWindow, entry?.context_window, entry?.model_context_window,
    metadata?.window, metadata?.contextWindow, metadata?.context_window, metadata?.model_context_window,
    usage?.contextWindow, usage?.context_window, usage?.model_context_window,
  );
}

function providerReading(provider, tokens, model, window, options = {}) {
  const metadata = getProviderModelMetadata(provider, model, options);
  return {
    tokens,
    model: metadata.model,
    contextWindow: firstNonnegative(window, metadata.contextWindow),
    ...(window != null ? { contextWindowExplicit: true } : {}),
  };
}

function parseAdditionalTranscriptLine(provider, line, options) {
  const entry = parseJsonLine(line);
  if (!entry) return null;
  const metadata = isObject(entry.metadata) ? entry.metadata : null;

  if (provider === "pi") {
    if (entry.type !== "message") return null;
    const message = isObject(entry.message) ? entry.message : null;
    if ((message?.role ?? entry.role) !== "assistant") return null;
    const usage = isObject(message?.usage) ? message.usage : entry.usage;
    const model = modelId(message?.model ?? entry.model);
    const tokens = usageTokens(usage, "pi");
    const window = explicitWindow(entry, metadata, usage);
    if (tokens == null && window == null && !model) return null;
    if (tokens == null && window == null) return null;
    return providerReading("pi", tokens, model, window, options);
  }

  if (provider !== "myflicker") return null;
  const normalizedType = String(entry.type ?? "").toLowerCase();
  const model = modelId(entry.model ?? entry.modelId ?? metadata?.model ?? metadata?.modelId);
  const usage = isObject(entry.usage) ? entry.usage : isObject(metadata?.usage) ? metadata.usage : null;
  const window = explicitWindow(entry, metadata, usage);
  if (normalizedType === "message") {
    if (String(entry.role ?? "").toLowerCase() !== "assistant") return null;
    const tokens = usageTokens(usage, "myflicker");
    if (tokens == null && window == null) return null;
    return providerReading("myflicker", tokens, model, window, options);
  }
  if (normalizedType !== "turn-metadata" && normalizedType !== "turn_metadata") return null;
  const tokens = usageTokens(usage, "myflicker");
  if (tokens == null && window == null) return null;
  return providerReading("myflicker", tokens, model, window, options);
}

function parseContextTranscriptLine(provider, line, options) {
  if (provider === "pi" || provider === "myflicker") return parseAdditionalTranscriptLine(provider, line, options);
  return parseTranscriptLine(provider, line, options);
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
      try { row = parseContextTranscriptLine(provider, line, parserOptions); } catch { return; }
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

function piModelCatalog(value) {
  if (!isObject(value)) return value;
  const models = Array.isArray(value.models) ? value.models : [];
  const providers = isObject(value.providers) ? value.providers : {};
  const entries = [...models];
  for (const [providerId, provider] of Object.entries(providers)) {
    const providerModels = Array.isArray(provider?.models)
      ? provider.models
      : isObject(provider?.models)
        ? Object.entries(provider.models).map(([id, model]) => ({ ...(isObject(model) ? model : {}), id }))
        : [];
    for (const model of providerModels) {
      if (!isObject(model)) continue;
      entries.push(model);
      const id = model.id ?? model.slug ?? model.model;
      if (typeof id === "string" && !id.includes("/")) entries.push({ ...model, id: `${providerId}/${id}` });
    }
  }
  return entries.length ? { models: entries } : value;
}

async function parserOptions(provider, transcript, home) {
  if (provider === "claude") {
    const configRoot = transcript.profileRoot;
    const claudeSettings = await readJson(path.join(configRoot, "settings.json"));
    const modelCatalog = await readJson(path.join(configRoot, "cache", "model-capabilities.json"));
    return { ...(claudeSettings ? { claudeSettings } : {}), ...(modelCatalog ? { modelCatalog } : {}) };
  }
  if (provider === "codex") {
    const codexModelsCache = await readJson(path.join(transcript.profileRoot, "models_cache.json"));
    return codexModelsCache ? { codexModelsCache } : {};
  }
  if (provider === "pi") {
    const candidates = [
      path.join(path.dirname(transcript.profileRoot), "models.json"),
      path.join(home, ".pi", "agent", "models.json"),
    ];
    let catalog = null;
    for (const candidate of new Set(candidates)) {
      catalog = await readJson(candidate);
      if (catalog) break;
    }
    return catalog ? { modelCatalog: piModelCatalog(catalog) } : {};
  }
  if (provider !== "antigravity") return {};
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
  const historyContext = await providerHistoryContext(path.resolve(home), env);
  const providers = historyContext.providers.flatMap((record) => {
    const provider = contextProviderForRecord(record);
    const options = { home: path.resolve(home), env, paths: historyContext.paths };
    const root = provider ? providerRoot(record, options) : null;
    const profileRoot = provider && root ? providerProfileRoot(record, options) : null;
    return provider && root && profileRoot ? [{ provider, record, root, profileRoot }] : [];
  });
  const allTerminals = localLiveTerminals(json(list.stdout), historyContext.providers);
  const terminals = allTerminals.filter((terminal) => !skipped.has(terminal.address));
  if (!terminals.length) return { readings: {} };

  const homePath = path.resolve(home);
  const contexts = [];
  for (const terminal of terminals) {
    const detectedProvider = supportedProviderForTerminal(terminal, historyContext.providers);
    const providerConfig = providers.find((item) => item.provider === detectedProvider || item.record.id === detectedProvider);
    if (!providerConfig) continue;
    const { provider, record, root, profileRoot } = providerConfig;
    const result = await command(runner, "hc", ["get", terminal.address, "--json"]);
    const info = result.code === 0 ? json(result.stdout) : null;
    if (!info) continue;
    contexts.push({
      terminal,
      provider,
      record,
      root,
      profileRoot,
      info,
      pids: pidsFrom(info),
      cwd: terminalCwd(info, terminal),
      transcript: null,
    });
  }

  const piAddressesByCwd = new Map();
  let hasUnlocatedSkippedPi = false;
  for (const terminal of allTerminals) {
    const detectedProvider = supportedProviderForTerminal(terminal, historyContext.providers);
    const providerConfig = providers.find((item) => item.provider === detectedProvider || item.record.id === detectedProvider);
    if (providerConfig?.provider !== "pi") continue;
    const cwd = terminalCwd({}, terminal);
    if (!cwd) {
      if (skipped.has(terminal.address)) hasUnlocatedSkippedPi = true;
      continue;
    }
    const canonicalCwd = await realPath(cwd);
    if (!piAddressesByCwd.has(canonicalCwd)) piAddressesByCwd.set(canonicalCwd, new Set());
    piAddressesByCwd.get(canonicalCwd).add(terminal.address);
  }
  for (const context of contexts) {
    if (context.provider !== "pi" || !context.cwd) continue;
    const cwd = await realPath(context.cwd);
    context.canonicalCwd = cwd;
    if (!piAddressesByCwd.has(cwd)) piAddressesByCwd.set(cwd, new Set());
    piAddressesByCwd.get(cwd).add(context.terminal.address);
  }

  for (const context of contexts) {
    const { terminal, provider, root, profileRoot, info, pids, cwd } = context;
    let transcript = null;
    if (provider === "claude") {
      transcript = await findClaudeTranscript(info, pids, root, profileRoot);
    } else if (provider === "pi") {
      transcript = await findPiTranscript(terminal, info, pids, root, cwd, runner,
        !hasUnlocatedSkippedPi && piAddressesByCwd.get(context.canonicalCwd)?.size === 1);
    } else if (provider === "myflicker") {
      transcript = await findMyFlickerTranscript(terminal, info, pids, context.record, root, cwd, env, homePath, historyContext.paths, runner);
    } else {
      const names = await openFileNames(pids, runner);
      if (provider === "codex") {
        const file = codexRollout(names, root);
        if (file) transcript = { file, profileRoot };
      } else {
        const opened = antigravityDatabase(names, profileRoot);
        if (opened) transcript = antigravityTranscript(opened.profileRoot, opened.id);
      }
    }
    context.transcript = transcript;
  }

  const unresolvedCodex = contexts.some((item) => item.provider === "codex" && !item.transcript);
  if (unresolvedCodex) {
    const root = contexts.find((item) => item.provider === "codex")?.profileRoot;
    const fallbacks = root ? await codexFallbacks(root, contexts) : new Map();
    for (const context of contexts) if (context.provider === "codex" && !context.transcript) context.transcript = fallbacks.get(context.terminal.address) ?? null;
  }
  const unresolvedAgy = contexts.some((item) => item.provider === "antigravity" && !item.transcript);
  if (unresolvedAgy) {
    const root = contexts.find((item) => item.provider === "antigravity")?.profileRoot;
    const fallbacks = root ? await antigravityFallbacks(root, contexts) : new Map();
    for (const context of contexts) if (context.provider === "antigravity" && !context.transcript) context.transcript = fallbacks.get(context.terminal.address) ?? null;
  }

  const statePathResolved = path.resolve(statePath);
  const state = await loadTuiContextState(statePathResolved);
  const readings = {};
  let changed = false;
  for (const context of contexts) {
    if (!context.transcript) continue;
    const options = await parserOptions(context.provider, context.transcript, homePath);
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

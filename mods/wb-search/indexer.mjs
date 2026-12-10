import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractAgyWorkspacePaths,
  parseAgyTurn,
  parseClaudeTurn,
  parseCodexTurn,
  parseMyFlickerTurn,
  parsePiTurn,
  previewSession as historyPreviewSession,
  stripInjectedContext,
} from "../wb-history/history-cli.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_APP_HOME = () => process.env.HERDR_APP_HOME || ROOT;
const DATABASE_RELATIVE_PATH = path.join("data", "quartz", "omnisearch.db");
const MAX_FIRST_MESSAGE = 200;
const MAX_CODEX_INDEX_BYTES = 2 * 1024 * 1024;
const SESSION_STAT_BATCH_SIZE = 64;
const HISTORY_DRIVERS = new Set(["claude-jsonl", "codex-jsonl", "agy-jsonl", "pi-jsonl", "myflicker-jsonl"]);
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const POLLUTED_CONTEXT_RE = /<(?:system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)\b/i;

function cleanTitle(value) {
  return stripInjectedContext(value) || null;
}

let databaseSyncPromise;
async function databaseSyncClass() {
  if (!databaseSyncPromise) {
    databaseSyncPromise = import("node:sqlite").then((module) => module.DatabaseSync).catch((error) => {
      throw new Error("Omnisearch requires Node.js with node:sqlite support", { cause: error });
    });
  }
  return databaseSyncPromise;
}

function databasePath(appHome) {
  return path.join(path.resolve(String(appHome)), DATABASE_RELATIVE_PATH);
}

async function openIndex(appHome) {
  const file = databasePath(appHome);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const DatabaseSync = await databaseSyncClass();
  const database = new DatabaseSync(file);
  try {
    database.exec("PRAGMA busy_timeout = 30000");
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("BEGIN IMMEDIATE");
    database.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        session_id TEXT NOT NULL,
        session_ref TEXT NOT NULL,
        cwd TEXT,
        title TEXT,
        first_message TEXT,
        updated_at INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        is_skipped INTEGER NOT NULL DEFAULT 0,
        is_subagent INTEGER NOT NULL DEFAULT 0,
        has_rollout_content INTEGER NOT NULL DEFAULT 0,
        rollout_title TEXT,
        rollout_updated_at INTEGER,
        codex_index_title TEXT,
        codex_index_updated_at INTEGER,
        codex_index_seen INTEGER NOT NULL DEFAULT 0
      )
    `);
    const sessionColumns = new Set(database.prepare("PRAGMA table_info(sessions)").all().map((column) => column.name));
    for (const [name, definition] of [
      ["is_skipped", "INTEGER NOT NULL DEFAULT 0"],
      ["is_subagent", "INTEGER NOT NULL DEFAULT 0"],
      ["has_rollout_content", "INTEGER NOT NULL DEFAULT 0"],
      ["rollout_title", "TEXT"],
      ["rollout_updated_at", "INTEGER"],
      ["codex_index_title", "TEXT"],
      ["codex_index_updated_at", "INTEGER"],
      ["codex_index_seen", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!sessionColumns.has(name)) database.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`);
    }
    let ftsAvailable = false;
    try {
      database.exec("CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(title, first_message, body, cwd)");
      const schema = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'sessions_fts'").get()?.sql ?? "";
      ftsAvailable = /USING\s+fts5\s*\(/i.test(schema);
    } catch {}
    if (!ftsAvailable) {
      database.exec("CREATE TABLE IF NOT EXISTS sessions_fts (title TEXT, first_message TEXT, body TEXT, cwd TEXT)");
    }
    database.exec("COMMIT");
    return { database, ftsAvailable };
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    database.close();
    throw error;
  }
}

function safeJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

async function* jsonl(file) {
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const row = safeJson(line);
      if (row && typeof row === "object" && !Array.isArray(row)) yield row;
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

function trimmed(value) {
  return String(value ?? "").trim();
}

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mergeText(previous, next) {
  if (!previous) return next;
  if (!next || previous === next || previous.startsWith(next)) return previous;
  if (next.startsWith(previous)) return next;
  return `${previous}\n${next}`;
}

async function normalizedCwd(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const absolute = path.resolve(value);
  try { return await fs.realpath(absolute); } catch { return absolute; }
}

async function providerModule(name, appHome) {
  const installed = path.join(appHome, "data", "quartz", "providers", `${name}.mjs`);
  try {
    await fs.access(installed);
    return await import(pathToFileURL(installed).href);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const source = path.join(ROOT, "runtime", "providers", `${name}.mjs`);
  return import(pathToFileURL(source).href);
}

async function providerContext(appHome) {
  const [registry, paths] = await Promise.all([
    providerModule("registry", appHome),
    providerModule("history-paths", appHome),
  ]);
  return { providers: registry.loadProviderRegistry({ appHome }), paths };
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
  if (provider.id !== "myflicker" || history.driver !== "myflicker-jsonl" || history.rootDir !== ".myflicker/projects") return [primary];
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

async function readJsonlSession(provider, sessionRef, sourceRef, driver, stat, fallbackCwd = null, fallbackTitle = null, fallbackUpdatedAt = null) {
  const turns = [];
  const seen = new Map();
  let cwd = fallbackCwd;
  let title = driver === "agy-jsonl" ? null : cleanTitle(fallbackTitle);
  let rolloutTitle = null;
  let sessionId = null;
  let updatedAt = Math.max(stat.mtimeMs, fallbackUpdatedAt ?? 0);
  let rolloutUpdatedAt = stat.mtimeMs;
  let hasCodexUserEvent = false;
  let subagent = false;
  const pendingTurns = [];
  for await (const row of jsonl(sourceRef)) {
    const rowUpdatedAt = timestampMs(row.updated_at ?? row.created_at ?? row.timestamp ?? row.occurredAt);
    if (rowUpdatedAt != null) {
      updatedAt = Math.max(updatedAt, rowUpdatedAt);
      if (driver === "codex-jsonl") rolloutUpdatedAt = Math.max(rolloutUpdatedAt, rowUpdatedAt);
    }
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    if (driver === "claude-jsonl") {
      if (row.type === "custom-title" && typeof row.customTitle === "string" && row.customTitle.trim()) title = cleanTitle(row.customTitle) ?? title;
      if (row.type === "session_info" && typeof row.name === "string" && row.name.trim()) title = cleanTitle(row.name) ?? title;
    } else if (driver === "codex-jsonl" && row.type === "session_meta") {
      const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
      if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
      sessionId ??= typeof payload.id === "string" ? payload.id : null;
      if (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()) subagent = true;
      if (payload.source && typeof payload.source === "object" && payload.source.subagent) subagent = true;
      if (typeof payload.session_id === "string" && payload.session_id && typeof payload.id === "string" && payload.id && payload.session_id !== payload.id) subagent = true;
      const candidate = cleanTitle(payload.name ?? payload.title);
      if (candidate) {
        rolloutTitle = candidate;
        title = rolloutTitle;
      }
    } else if (driver === "pi-jsonl" && row.type === "session") {
      if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
      sessionId ??= typeof row.id === "string" ? row.id : null;
      const candidate = cleanTitle(row.name ?? row.title);
      if (candidate) title = candidate;
    } else if (driver === "myflicker-jsonl") {
      if (row.type === "custom-title") {
        const generatedTitle = row.meta?.generatedTitle;
        const candidate = cleanTitle(generatedTitle ?? row.customTitle ?? row.custom_title ?? row.title);
        if (candidate) title = candidate;
      } else if (!title) {
        const candidate = cleanTitle(row.title ?? row.customTitle ?? row.custom_title);
        if (candidate) title = candidate;
      }
    } else if (driver === "agy-jsonl" && !title) {
      const candidate = cleanTitle(row.title ?? row.custom_title ?? row.customTitle);
      if (candidate) title = candidate;
    }

    let turn = null;
    if (driver === "claude-jsonl") turn = parseClaudeTurn(row);
    else if (driver === "codex-jsonl") turn = parseCodexTurn(row);
    else if (driver === "agy-jsonl") turn = parseAgyTurn(row);
    else if (driver === "pi-jsonl") turn = parsePiTurn(row);
    else if (driver === "myflicker-jsonl") turn = parseMyFlickerTurn(row);
    if (!turn) continue;
    if (driver === "codex-jsonl" && turn.role === "user" && turn.source === "event") hasCodexUserEvent = true;
    pendingTurns.push(turn);
  }

  for (const turn of pendingTurns) {
    if (driver === "codex-jsonl" && hasCodexUserEvent && turn.role === "user" && turn.source !== "event") continue;
    const text = turn.role === "user" ? stripInjectedContext(turn.text) : trimmed(turn.text);
    if (!text) continue;
    if (turn.key && seen.has(turn.key)) {
      const existing = seen.get(turn.key);
      existing.text = mergeText(existing.text, text);
      continue;
    }
    const item = { role: turn.role, text };
    if (turn.key) seen.set(turn.key, item);
    turns.push(item);
  }
  const firstMessage = turns.find((turn) => turn.role === "user")?.text ?? "";
  const normalized = await normalizedCwd(cwd);
  if (!sessionId) {
    const name = path.basename(sessionRef);
    sessionId = driver === "agy-jsonl" ? name.replace(/\.db$/i, "") : name.replace(/\.jsonl$/i, "");
    if (driver === "codex-jsonl") sessionId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1] ?? sessionId;
  }
  if (driver === "codex-jsonl") {
    const name = path.basename(sessionRef);
    sessionId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1] ?? sessionId;
  }
  if ((driver === "pi-jsonl" || driver === "myflicker-jsonl") && !title) title = firstMessage || null;
  const effectiveTitle = driver === "codex-jsonl" ? cleanTitle(fallbackTitle) || rolloutTitle || null : title || null;
  return {
    key: `${provider.id}|${sessionRef}`,
    provider: provider.id,
    sessionId,
    sessionRef,
    cwd: normalized,
    title: effectiveTitle,
    subagent,
    rolloutTitle: driver === "codex-jsonl" ? rolloutTitle : null,
    rolloutUpdatedAt: driver === "codex-jsonl" ? Math.trunc(rolloutUpdatedAt) : null,
    codexIndexTitle: driver === "codex-jsonl" ? fallbackTitle ?? null : null,
    codexIndexUpdatedAt: driver === "codex-jsonl" && fallbackUpdatedAt != null ? Math.trunc(fallbackUpdatedAt) : null,
    codexIndexSeen: driver === "codex-jsonl" ? 1 : 0,
    firstMessage: firstMessage.length > MAX_FIRST_MESSAGE ? `${firstMessage.slice(0, MAX_FIRST_MESSAGE - 1).trimEnd()}…` : firstMessage,
    body: turns.map((turn) => turn.text).join("\n"),
    turns,
    skip: subagent || (!effectiveTitle && !firstMessage && turns.length === 0),
    hasRolloutContent: turns.length > 0,
    updatedAt: Math.trunc(updatedAt),
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
  };
}

async function entriesOrEmpty(root) {
  try { return await fs.readdir(root, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function* jsonlFilesInDirectories(root, acceptDirectory = () => true, acceptFile = () => true) {
  for (const directory of await entriesOrEmpty(root)) {
    if (!directory.isDirectory() || !acceptDirectory(directory.name)) continue;
    const directoryPath = path.join(root, directory.name);
    for (const entry of await entriesOrEmpty(directoryPath)) {
      if (entry.isFile() && entry.name.endsWith(".jsonl") && !entry.name.endsWith(".lock") && acceptFile(entry.name)) {
        yield { sessionRef: path.join(directoryPath, entry.name) };
      }
    }
  }
}

async function* findCodexRollouts(root) {
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await entriesOrEmpty(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        yield { sessionRef: file };
      }
    }
  }
}

async function codexSessionIndex(codexRoot) {
  let buffer;
  try { buffer = await fs.readFile(path.join(codexRoot, "session_index.jsonl")); }
  catch (error) { if (error?.code === "ENOENT") return new Map(); throw error; }
  if (buffer.length > MAX_CODEX_INDEX_BYTES) {
    buffer = buffer.subarray(buffer.length - MAX_CODEX_INDEX_BYTES);
    const newline = buffer.indexOf(0x0a);
    if (newline >= 0) buffer = buffer.subarray(newline + 1);
  }
  const index = new Map();
  for (const line of buffer.toString("utf8").split(/\r?\n/)) {
    const row = safeJson(line);
    if (!row || typeof row.id !== "string") continue;
    const updatedAt = timestampMs(row.updated_at ?? row.updatedAt);
    const candidate = row.title ?? row.thread_name ?? row.name;
    const previous = index.get(row.id);
    if (!previous || updatedAt != null && (previous.updatedAt == null || updatedAt > previous.updatedAt)) {
      index.set(row.id, { updatedAt, title: typeof candidate === "string" && candidate.trim() ? candidate.trim() : null });
    }
  }
  return index;
}

function codexSessionId(sessionRef) {
  return /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(sessionRef)?.[1] ?? null;
}

async function agyProfiles(root) {
  const profiles = [root];
  for (const entry of await entriesOrEmpty(root)) {
    if (entry.isDirectory()) profiles.push(path.join(root, entry.name));
  }
  return profiles;
}

function agyTranscriptPath(profileRoot, id) {
  const logs = path.join(profileRoot, "brain", id, ".system_generated", "logs");
  return [path.join(logs, "transcript_full.jsonl"), path.join(logs, "transcript.jsonl")];
}

async function* agySessionFiles(root) {
  for (const profileRoot of await agyProfiles(root)) {
    const conversations = path.join(profileRoot, "conversations");
    for (const entry of await entriesOrEmpty(conversations)) {
      if (!entry.isFile() || !entry.name.endsWith(".db") || !/^[A-Za-z0-9_-]{16,128}\.db$/.test(entry.name)) continue;
      const sessionRef = path.join(conversations, entry.name);
      const id = entry.name.slice(0, -3);
      const transcriptRef = (await Promise.all(agyTranscriptPath(profileRoot, id).map(async (file) => {
        try { return (await fs.stat(file)).isFile() ? file : null; } catch { return null; }
      }))).find(Boolean) ?? null;
      yield { sessionRef, transcriptRef, profileRoot, id };
    }
  }
}

async function* sessionFiles(provider, roots) {
  const driver = provider.history.driver;
  for (const root of roots) {
    if (driver === "claude-jsonl") yield* jsonlFilesInDirectories(root, () => true, (name) => !name.startsWith("agent-"));
    else if (driver === "codex-jsonl") {
      const index = await codexSessionIndex(path.dirname(root));
      for await (const descriptor of findCodexRollouts(root)) {
        const id = codexSessionId(descriptor.sessionRef);
        yield { ...descriptor, ...(id ? index.get(id) : null) };
      }
    }
    else if (driver === "pi-jsonl") yield* jsonlFilesInDirectories(root, (name) => name.startsWith("--") && name.endsWith("--"));
    else if (driver === "myflicker-jsonl") yield* jsonlFilesInDirectories(root);
    else if (driver === "agy-jsonl") yield* agySessionFiles(root);
  }
}

async function* sessionFileBatches(provider, roots, batchSize = SESSION_STAT_BATCH_SIZE) {
  let batch = [];
  for await (const descriptor of sessionFiles(provider, roots)) {
    batch.push(descriptor);
    if (batch.length === batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

async function sessionStat(descriptor, driver) {
  const stat = await fs.stat(descriptor.sessionRef);
  if (driver === "codex-jsonl") return { mtimeMs: stat.mtimeMs, size: stat.size };
  if (driver === "myflicker-jsonl") {
    const locks = await Promise.all(myflickerLockPaths(descriptor.sessionRef).map((file) => fs.stat(file).catch(() => null)));
    return {
      mtimeMs: Math.max(stat.mtimeMs, ...locks.map((lock) => lock?.mtimeMs ?? 0)),
      size: stat.size + locks.reduce((sum, lock) => sum + (lock?.size ?? 0), 0),
    };
  }
  if (driver !== "agy-jsonl") return { mtimeMs: stat.mtimeMs, size: stat.size };
  const walStat = await fs.stat(`${descriptor.sessionRef}-wal`).catch(() => null);
  const transcriptStat = descriptor.transcriptRef ? await fs.stat(descriptor.transcriptRef) : null;
  return {
    mtimeMs: Math.max(stat.mtimeMs, walStat?.mtimeMs ?? 0, transcriptStat?.mtimeMs ?? 0),
    size: stat.size + (walStat?.size ?? 0) + (transcriptStat?.size ?? 0),
  };
}

function myflickerLockPaths(sessionRef) {
  const stem = path.basename(sessionRef, ".jsonl");
  return [path.join(path.dirname(sessionRef), `${stem}.lock`), `${sessionRef}.lock`];
}

async function myflickerLockCwd(sessionRef) {
  for (const lockPath of myflickerLockPaths(sessionRef)) {
    try {
      const lock = safeJson(await fs.readFile(lockPath, "utf8"));
      if (typeof lock?.cwd === "string" && lock.cwd.trim()) return lock.cwd;
    } catch {}
  }
  return null;
}

function readVarint(buffer, start) {
  let value = 0n, shift = 0n, offset = start;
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
    const number = Number(key.value >> 3n), wire = Number(key.value & 7n);
    if (!number) break;
    if (wire === 0) {
      const value = readVarint(buffer, offset);
      if (!value) break;
      fields.push({ number, wire, value: value.value });
      offset = value.offset;
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4;
      if (offset + width > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, offset + width) });
      offset += width;
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length)) break;
      offset = length.offset;
      const end = offset + Number(length.value);
      if (end > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, end) });
      offset = end;
    } else break;
  }
  return fields;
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

function parseAgyDatabaseTurn(row) {
  if (row.step_type === 14) {
    const text = protobufStringsAt(row.step_payload, [19, 2])[0] ?? protobufStringsAt(row.step_payload, [19, 3, 1])[0];
    return text ? { role: "user", text: text.replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/, "$1").trim() } : null;
  }
  if (row.step_type === 15) {
    const text = protobufStringsAt(row.step_payload, [20, 1])[0];
    return text ? { role: "assistant", text } : null;
  }
  return null;
}

async function readAgyDatabase(profileRoot, id) {
  const file = path.join(profileRoot, "conversations", `${id}.db`);
  const DatabaseSync = await databaseSyncClass();
  let database;
  const turns = [];
  let cwd = null;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    try {
      for (const row of database.prepare("SELECT step_type, step_payload FROM steps ORDER BY idx").all()) {
        const turn = parseAgyDatabaseTurn(row);
        if (turn?.text?.trim()) turns.push({ role: turn.role, text: turn.text.trim() });
      }
    } catch {}
    try {
      const metadata = database.prepare("SELECT data FROM trajectory_metadata_blob").all();
      for (const row of metadata) {
        const candidate = extractAgyWorkspacePaths(row.data)[0];
        if (candidate) { cwd = candidate; break; }
      }
    } catch {}
  } catch {
    // Older or incomplete conversation databases may not expose transcript tables.
  } finally {
    database?.close();
  }
  return { cwd, title: null, turns };
}

async function readAgyHistory(profileRoot, id) {
  const file = path.join(profileRoot, "history.jsonl");
  let cwd = null, title = null;
  try {
    for await (const row of jsonl(file)) {
      if (row.conversationId !== id) continue;
      if (!cwd && typeof row.workspace === "string") cwd = row.workspace;
      if (typeof row.display === "string" && row.display.trim()) title = row.display.trim();
    }
  } catch {}
  return { cwd, title };
}

async function readSession(provider, descriptor, stat) {
  const driver = provider.history.driver;
  if (driver === "codex-jsonl") {
    return readJsonlSession(provider, descriptor.sessionRef, descriptor.sessionRef, driver, stat, null, descriptor.title, descriptor.updatedAt);
  }
  if (driver === "myflicker-jsonl") {
    const fallbackCwd = await myflickerLockCwd(descriptor.sessionRef);
    return readJsonlSession(provider, descriptor.sessionRef, descriptor.sessionRef, driver, stat, fallbackCwd);
  }
  if (driver !== "agy-jsonl") return readJsonlSession(provider, descriptor.sessionRef, descriptor.sessionRef, driver, stat);
  const fallback = await readAgyHistory(descriptor.profileRoot, descriptor.id);
  const data = descriptor.transcriptRef
    ? await readJsonlSession(provider, descriptor.sessionRef, descriptor.transcriptRef, driver, stat, fallback.cwd, fallback.title)
    : null;
  const databaseData = data ? null : await readAgyDatabase(descriptor.profileRoot, descriptor.id);
  const turns = data
    ? null
    : databaseData.turns
      .map((turn) => ({ role: turn.role, text: turn.role === "user" ? stripInjectedContext(turn.text) : turn.text }))
      .filter((turn) => turn.text);
  const cwd = await normalizedCwd(data?.cwd ?? databaseData?.cwd ?? fallback.cwd);
  const firstMessage = (data?.turns ?? turns).find((turn) => turn.role === "user")?.text ?? "";
  const title = data?.title ?? cleanTitle(fallback.title) ?? (firstMessage || null);
  return {
    key: `${provider.id}|${descriptor.sessionRef}`,
    provider: provider.id,
    sessionId: descriptor.id,
    sessionRef: descriptor.sessionRef,
    cwd,
    title,
    firstMessage: firstMessage.length > MAX_FIRST_MESSAGE ? `${firstMessage.slice(0, MAX_FIRST_MESSAGE - 1).trimEnd()}…` : firstMessage,
    body: (data?.turns ?? turns).map((turn) => turn.text).join("\n"),
    skip: !title && !firstMessage && !(data?.turns ?? turns).length,
    hasRolloutContent: (data?.turns ?? turns).length > 0,
    updatedAt: Math.trunc(Math.max(stat.mtimeMs, data?.updatedAt ?? 0)),
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
  };
}

function sameIndexRecord(previous, record) {
  return previous
    && previous.provider === record.provider
    && previous.session_id === record.sessionId
    && previous.session_ref === record.sessionRef
    && previous.cwd === record.cwd
    && previous.title === record.title
    && previous.first_message === record.firstMessage
    && previous.updated_at === record.updatedAt
    && previous.mtime_ms === record.mtimeMs
    && previous.size_bytes === record.sizeBytes
    && previous.is_skipped === Number(Boolean(record.skip))
    && previous.is_subagent === Number(Boolean(record.subagent))
    && previous.has_rollout_content === Number(Boolean(record.hasRolloutContent))
    && previous.rollout_title === (record.rolloutTitle ?? null)
    && previous.rollout_updated_at === (record.rolloutUpdatedAt ?? null)
    && previous.codex_index_title === (record.codexIndexTitle ?? null)
    && previous.codex_index_updated_at === (record.codexIndexUpdatedAt ?? null)
    && previous.codex_index_seen === (record.codexIndexSeen ?? 0);
}

function saveSession(database, record, previous) {
  if (sameIndexRecord(previous, record)) return "skipped";
  const isSkipped = Number(Boolean(record.skip));
  const indexedTextChanged = !isSkipped && (!previous || !database.prepare(`
    SELECT title IS ? AND first_message IS ? AND body IS ? AND cwd IS ? AS same
    FROM sessions_fts WHERE rowid = ?
  `).get(record.title ?? "", record.firstMessage ?? "", record.body ?? "", record.cwd ?? "", previous.rowid)?.same);
  if (previous) {
    database.prepare(`
      UPDATE sessions SET provider = ?, session_id = ?, session_ref = ?, cwd = ?, title = ?,
        first_message = ?, updated_at = ?, mtime_ms = ?, size_bytes = ?, is_skipped = ?, is_subagent = ?, has_rollout_content = ?,
        rollout_title = ?, rollout_updated_at = ?, codex_index_title = ?, codex_index_updated_at = ?, codex_index_seen = ?
      WHERE key = ?
    `).run(record.provider, record.sessionId, record.sessionRef, record.cwd, record.title, record.firstMessage,
      record.updatedAt, record.mtimeMs, record.sizeBytes, isSkipped, Number(Boolean(record.subagent)),
      Number(Boolean(record.hasRolloutContent)), record.rolloutTitle ?? null,
      record.rolloutUpdatedAt ?? null, record.codexIndexTitle ?? null, record.codexIndexUpdatedAt ?? null,
      record.codexIndexSeen ?? 0, record.key);
  } else {
    database.prepare(`
      INSERT INTO sessions (
        key, provider, session_id, session_ref, cwd, title, first_message, updated_at, mtime_ms, size_bytes,
        is_skipped, is_subagent, has_rollout_content, rollout_title, rollout_updated_at, codex_index_title, codex_index_updated_at, codex_index_seen
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.key, record.provider, record.sessionId, record.sessionRef, record.cwd, record.title,
      record.firstMessage, record.updatedAt, record.mtimeMs, record.sizeBytes, isSkipped,
      Number(Boolean(record.subagent)), Number(Boolean(record.hasRolloutContent)), record.rolloutTitle ?? null,
      record.rolloutUpdatedAt ?? null, record.codexIndexTitle ?? null, record.codexIndexUpdatedAt ?? null,
      record.codexIndexSeen ?? 0);
  }
  if (isSkipped && previous) {
    database.prepare("DELETE FROM sessions_fts WHERE rowid = ?").run(previous.rowid);
  } else if (indexedTextChanged) {
    const rowid = previous?.rowid ?? database.prepare("SELECT rowid FROM sessions WHERE key = ?").get(record.key).rowid;
    if (previous) database.prepare("DELETE FROM sessions_fts WHERE rowid = ?").run(rowid);
    database.prepare("INSERT INTO sessions_fts (rowid, title, first_message, body, cwd) VALUES (?, ?, ?, ?, ?)")
      .run(rowid, record.title ?? "", record.firstMessage ?? "", record.body ?? "", record.cwd ?? "");
  }
  return previous ? "updated" : "indexed";
}

function codexSidecarChanged(previous, descriptor) {
  return previous.codex_index_seen !== 1
    || previous.codex_index_title !== (descriptor.title ?? null)
    || previous.codex_index_updated_at !== (descriptor.updatedAt == null ? null : Math.trunc(descriptor.updatedAt));
}

function syncCodexMetadata(database, previous, descriptor, stat) {
  const rawSidecarTitle = descriptor.title ?? null;
  const sidecarTitle = cleanTitle(rawSidecarTitle);
  const sidecarUpdatedAt = descriptor.updatedAt == null ? null : Math.trunc(descriptor.updatedAt);
  const rolloutUpdatedAt = previous.rollout_updated_at ?? Math.trunc(stat.mtimeMs);
  const title = sidecarTitle || cleanTitle(previous.rollout_title) || null;
  const updatedAt = Math.trunc(Math.max(rolloutUpdatedAt, sidecarUpdatedAt ?? 0));
  const isSkipped = Boolean(previous.is_subagent)
    || (!title && !previous.first_message && !previous.has_rollout_content);
  const wasSkipped = Boolean(previous.is_skipped);
  const titleChanged = previous.title !== title;
  const metadataChanged = titleChanged
    || previous.updated_at !== updatedAt
    || previous.mtime_ms !== stat.mtimeMs
    || previous.size_bytes !== stat.size
    || previous.codex_index_title !== rawSidecarTitle
    || previous.codex_index_updated_at !== sidecarUpdatedAt
    || previous.codex_index_seen !== 1
    || wasSkipped !== isSkipped;
  if (!metadataChanged) return "skipped";

  database.prepare(`
    UPDATE sessions SET title = ?, updated_at = ?, mtime_ms = ?, size_bytes = ?, is_skipped = ?,
      codex_index_title = ?, codex_index_updated_at = ?, codex_index_seen = 1 WHERE key = ?
  `).run(title, updatedAt, stat.mtimeMs, stat.size, Number(isSkipped), rawSidecarTitle, sidecarUpdatedAt, previous.key);

  if (!wasSkipped && isSkipped) {
    database.prepare("DELETE FROM sessions_fts WHERE rowid = ?").run(previous.rowid);
  } else if (wasSkipped && !isSkipped) {
    database.prepare("DELETE FROM sessions_fts WHERE rowid = ?").run(previous.rowid);
    database.prepare("INSERT INTO sessions_fts (rowid, title, first_message, body, cwd) VALUES (?, ?, ?, '', ?)")
      .run(previous.rowid, title ?? "", previous.first_message ?? "", previous.cwd ?? "");
  } else if (titleChanged && !isSkipped) {
    database.prepare("UPDATE sessions_fts SET title = ? WHERE rowid = ?").run(title ?? "", previous.rowid);
  }
  return "updated";
}

/** Incrementally index configured local history sessions into appHome's SQLite database. */
async function indexSessionsNow({ appHome = DEFAULT_APP_HOME(), home = os.homedir(), env = process.env } = {}) {
  const { database } = await openIndex(appHome);
  const stats = { indexed: 0, updated: 0, skipped: 0, removed: 0 };
  try {
    const context = await providerContext(path.resolve(String(appHome)));
    const records = context.providers.filter((provider) => HISTORY_DRIVERS.has(provider.history?.driver));
    const rootOptions = { home, env, paths: context.paths };
    database.exec("BEGIN IMMEDIATE");
    const existingRows = database.prepare(`
      SELECT rowid, key, provider, session_id, session_ref, cwd, title, first_message, updated_at, mtime_ms, size_bytes,
        is_skipped, is_subagent, has_rollout_content, rollout_title, rollout_updated_at, codex_index_title,
        codex_index_updated_at, codex_index_seen
      FROM sessions
    `).all();
    const existing = new Map(existingRows.map((row) => [row.key, row]));
    const seen = new Set();
    for (const provider of records) {
      const myflickerIds = new Set();
      for await (const descriptors of sessionFileBatches(provider, historyRoots(provider, rootOptions))) {
        const statsByDescriptor = await Promise.all(descriptors.map((descriptor) => sessionStat(descriptor, provider.history.driver)));
        for (let index = 0; index < descriptors.length; index += 1) {
          const descriptor = descriptors[index];
          const stat = statsByDescriptor[index];
          const key = `${provider.id}|${descriptor.sessionRef}`;
          const previous = existing.get(key);
          const requiresCodexMetadataMigration = previous && provider.history.driver === "codex-jsonl"
            && previous.codex_index_seen !== 1;
          const requiresContextSanitization = previous
            && (POLLUTED_CONTEXT_RE.test(previous.title ?? "") || POLLUTED_CONTEXT_RE.test(previous.first_message ?? ""));
          const unchanged = previous && previous.mtime_ms === stat.mtimeMs && previous.size_bytes === stat.size
            && !requiresCodexMetadataMigration && !requiresContextSanitization;
          if (unchanged && provider.history.driver === "codex-jsonl" && codexSidecarChanged(previous, descriptor)) {
            seen.add(key);
            stats[syncCodexMetadata(database, previous, descriptor, stat)] += 1;
            continue;
          }
          if (unchanged) {
            if (provider.history.driver === "myflicker-jsonl" && !previous.is_skipped) {
              const id = `${previous.session_id}|${previous.cwd ?? ""}`;
              if (myflickerIds.has(id)) continue;
              myflickerIds.add(id);
            }
            seen.add(key);
            stats.skipped += 1;
            continue;
          }
          const record = await readSession(provider, descriptor, stat);
          if (provider.history.driver === "myflicker-jsonl" && !record.skip) {
            const id = `${record.sessionId}|${record.cwd ?? ""}`;
            if (myflickerIds.has(id)) continue;
            myflickerIds.add(id);
          }
          seen.add(key);
          stats[saveSession(database, record, previous)] += 1;
        }
      }
    }
    for (const row of existingRows) {
      if (seen.has(row.key)) continue;
      database.prepare("DELETE FROM sessions_fts WHERE rowid = ?").run(row.rowid);
      database.prepare("DELETE FROM sessions WHERE key = ?").run(row.key);
      stats.removed += 1;
    }
    database.exec("COMMIT");
    return stats;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    database.close();
  }
}

let indexing = Promise.resolve();
export function indexSessions(options = {}) {
  const pending = indexing.then(() => indexSessionsNow(options));
  indexing = pending.then(
    () => { return; },
    () => { return; },
  );
  return pending;
}

function ftsQuery(query) {
  return query.trim().split(/\s+/u).filter(Boolean).map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
}

function termsFor(query) {
  return query.trim().split(/\s+/u).filter(Boolean);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textSnippet(value, terms) {
  const text = String(value ?? "");
  if (!text) return "";
  const lower = text.toLocaleLowerCase();
  const at = terms.map((term) => lower.indexOf(term.toLocaleLowerCase())).filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, at - 72);
  const end = Math.min(text.length, start + 200);
  const prefix = start ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const source = text.slice(start, end);
  if (!terms.length) return `${prefix}${source}${suffix}`;
  const matcher = new RegExp(terms.map(escapeRegex).join("|"), "giu");
  return `${prefix}${source.replace(matcher, (match) => `<mark>${match}</mark>`)}${suffix}`;
}

function resultSnippet(row, terms) {
  const snippets = [row.title_snippet, row.first_message_snippet, row.body_snippet, row.cwd_snippet].filter(Boolean);
  return snippets.find((value) => value.includes("<mark>"))
    ?? snippets[0]
    ?? textSnippet(row.snippet_text ?? row.title ?? row.first_message ?? row.cwd, terms);
}

async function normalizedFilterCwd(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return normalizedCwd(value);
}

/** Search indexed sessions. Each call first refreshes records whose file metadata changed. */
export async function searchSessions({ query = "", cwd, provider = "all", limit = 50, appHome = DEFAULT_APP_HOME(), home = os.homedir(), env = process.env } = {}) {
  const max = Number(limit);
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("limit must be a positive integer");
  await indexSessions({ appHome, home, env });
  const needle = String(query ?? "").trim();
  const terms = termsFor(needle);
  const kind = String(provider ?? "all").toLowerCase();
  const normalized = await normalizedFilterCwd(cwd);
  const { database, ftsAvailable } = await openIndex(appHome);
  try {
    let rows = null;
    if (needle && ftsAvailable && !HAS_CJK.test(needle)) {
      try {
        rows = database.prepare(`
          SELECT s.provider, s.session_id, s.session_ref, s.cwd, s.title, s.first_message, s.updated_at,
            snippet(sessions_fts, 0, '<mark>', '</mark>', ' … ', 18) AS title_snippet,
            snippet(sessions_fts, 1, '<mark>', '</mark>', ' … ', 18) AS first_message_snippet,
            snippet(sessions_fts, 2, '<mark>', '</mark>', ' … ', 18) AS body_snippet,
            snippet(sessions_fts, 3, '<mark>', '</mark>', ' … ', 18) AS cwd_snippet
          FROM sessions_fts JOIN sessions AS s ON s.rowid = sessions_fts.rowid
          WHERE sessions_fts MATCH ? AND s.is_skipped = 0 AND (? = 'all' OR s.provider = ?) AND (? IS NULL OR s.cwd = ?)
          ORDER BY s.updated_at DESC, s.provider, s.session_ref LIMIT ?
        `).all(ftsQuery(needle), kind, kind, normalized, normalized, max);
      } catch {
        rows = null;
      }
    }
    if (rows === null) {
      const where = ["s.is_skipped = 0", "(? = 'all' OR s.provider = ?)", "(? IS NULL OR s.cwd = ?)"];
      const term = terms[0] ?? "";
      const excerpt = terms.length
        ? `CASE
          WHEN instr(lower(coalesce(s.title, '')), lower(?)) > 0 THEN substr(s.title, max(1, instr(lower(s.title), lower(?)) - 72), 200)
          WHEN instr(lower(coalesce(s.first_message, '')), lower(?)) > 0 THEN substr(s.first_message, max(1, instr(lower(s.first_message), lower(?)) - 72), 200)
          WHEN instr(lower(coalesce(f.body, '')), lower(?)) > 0 THEN substr(f.body, max(1, instr(lower(f.body), lower(?)) - 72), 200)
          WHEN instr(lower(coalesce(s.cwd, '')), lower(?)) > 0 THEN substr(s.cwd, max(1, instr(lower(s.cwd), lower(?)) - 72), 200)
          ELSE '' END`
        : "coalesce(nullif(s.title, ''), nullif(s.first_message, ''), nullif(substr(f.body, 1, 200), ''), s.cwd, '')";
      const parameters = terms.length
        ? [term, term, term, term, term, term, term, term, kind, kind, normalized, normalized]
        : [kind, kind, normalized, normalized];
      for (const term of terms) {
        where.push("(coalesce(s.title, '') || char(10) || coalesce(s.first_message, '') || char(10) || coalesce(f.body, '') || char(10) || coalesce(s.cwd, '')) LIKE ? ESCAPE char(92)");
        parameters.push(`%${term.replace(/[\\%_]/g, "\\$&")}%`);
      }
      parameters.push(max);
      rows = database.prepare(`SELECT s.provider, s.session_id, s.session_ref, s.cwd, s.title, s.first_message,
        s.updated_at, ${excerpt} AS snippet_text FROM sessions AS s
        JOIN sessions_fts AS f ON f.rowid = s.rowid
        WHERE ${where.join(" AND ")}
        ORDER BY s.updated_at DESC, s.provider, s.session_ref LIMIT ?`).all(...parameters);
    }
    return rows.map((row) => ({
      provider: row.provider,
      sessionId: row.session_id,
      sessionRef: row.session_ref,
      cwd: row.cwd,
      title: row.title,
      snippet: resultSnippet(row, terms),
      updatedAt: row.updated_at,
    }));
  } finally {
    database.close();
  }
}

/** Delegate preview parsing to the shared history reader used by the history command. */
export async function previewSession({ provider, ref, turns = 8, appHome = DEFAULT_APP_HOME(), home = os.homedir(), env = process.env } = {}) {
  const result = await historyPreviewSession({ provider, ref, turns, appHome, home, env });
  return result.turns;
}

#!/usr/bin/env node

import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { consumeRecoveryPlan, normalizeSnapshot, providerSessionId, restoreCommand } from "./state.js";

const execFile = promisify(nodeExecFile);
const STATE_RELATIVE_PATH = path.join("data", "quartz-workspace-state.json");
const LAYOUT_HELLO = '{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1}}';
const LAYOUT_DOC_ID = 2;

export const statePath = (appHome) => path.join(appHome, STATE_RELATIVE_PATH);

async function providerRecords(appHome, { resolveCommands = Boolean(appHome) } = {}) {
  const appRoot = typeof appHome === "string" && appHome ? appHome : process.env.HERDR_APP_HOME;
  const loaded = await providerModule("registry", appRoot);
  if (!loaded || typeof loaded.loadProviderRegistry !== "function") return [];
  if (resolveCommands && typeof loaded.providerStatuses === "function") {
    return loaded.providerStatuses({ appHome: appRoot });
  }
  const records = loaded.loadProviderRegistry({ ...(appRoot ? { appHome: appRoot } : {}) });
  if (!Array.isArray(records)) throw new TypeError("provider registry must return an array");
  return records;
}

async function providerModule(name, appHome) {
  const appRoot = typeof appHome === "string" && appHome ? appHome : process.env.HERDR_APP_HOME;
  const candidates = [];
  if (appRoot) candidates.push(path.join(appRoot, "data", "quartz", "providers", `${name}.mjs`));
  candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../runtime/providers", `${name}.mjs`));
  for (const file of candidates) {
    try { await fs.access(file); }
    catch { continue; }
    return import(pathToFileURL(file).href);
  }
  return null;
}

async function myflickerFileResume(pane, providerRegistry, appHome) {
  const provider = pane?.agent ?? pane?.provider;
  const record = Array.isArray(providerRegistry) ? providerRegistry.find((item) => item?.id === provider) : null;
  const history = record?.history;
  const source = typeof pane?.sessionFile === "string" ? pane.sessionFile : null;
  const cwd = typeof pane?.cwd === "string" ? pane.cwd : null;
  if (history?.driver !== "myflicker-jsonl" || !source || !cwd || !history.rootDir) return false;

  const paths = await providerModule("history-paths", appHome);
  if (typeof paths?.myflickerProjectDirs !== "function") return false;
  const configHome = typeof history.envRoot === "string" ? process.env[history.envRoot] || null : null;
  const projectDirs = paths.myflickerProjectDirs(cwd, {
    home: os.homedir(),
    configHome,
    rootDir: history.rootDir,
    alternateRootDirs: Array.isArray(history.alternateRootDirs) ? history.alternateRootDirs : [],
  });
  if (projectDirs.length < 2) return false;

  let sourceFile;
  let legacyProjectDir;
  let nativeProjectDirs;
  try {
    [sourceFile, legacyProjectDir] = await Promise.all([
      fs.realpath(source),
      fs.realpath(projectDirs[0]),
    ]);
    nativeProjectDirs = await Promise.all(projectDirs.slice(1).map((directory) => fs.realpath(directory).catch(() => path.resolve(directory))));
    if (!(await fs.stat(sourceFile)).isFile()) return false;
  } catch {
    return false;
  }
  return sourceFile.toLowerCase().endsWith(".jsonl")
    && path.dirname(sourceFile) === legacyProjectDir
    && !nativeProjectDirs.includes(legacyProjectDir);
}

function fileReferenceRegistry(registry) {
  return registry.map((record) => record?.history?.driver === "myflicker-jsonl" && Array.isArray(record.tuiResumeArgs)
    ? { ...record, tuiResumeArgs: record.tuiResumeArgs.map((part) => part.replaceAll("{id}", "{ref}")) }
    : record);
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}

export async function readWorkspaceState(appHome) {
  if (typeof appHome !== "string" || !appHome) throw new TypeError("appHome is required");
  return normalizeSnapshot(await readJson(statePath(appHome)));
}

function withoutSavedAt(snapshot) {
  return { ...snapshot, savedAt: 0 };
}

/** Write only semantic changes, using a same-directory temporary file and rename. */
export async function writeWorkspaceState(appHome, value) {
  if (typeof appHome !== "string" || !appHome) throw new TypeError("appHome is required");
  const snapshot = normalizeSnapshot(value);
  if (!snapshot) throw new TypeError("snapshot must be a valid v1 workspace state");
  const file = statePath(appHome);
  const previous = await readWorkspaceState(appHome);
  if (previous && JSON.stringify(withoutSavedAt(previous)) === JSON.stringify(withoutSavedAt(snapshot))) {
    return { changed: false, snapshot: previous };
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { encoding: "utf8", flag: "wx" });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
  return { changed: true, snapshot };
}

export async function consumeWorkspaceState(appHome, keys) {
  const current = await readWorkspaceState(appHome);
  if (!current) return { changed: false, snapshot: null };
  const next = consumeRecoveryPlan(current, keys);
  const result = await writeWorkspaceState(appHome, next);
  return result;
}

/** Run an executable with input on stdin while preserving its output and exit status. */
export function runWithInput(command, args, input, { timeout = 10000, maxBuffer = 4 * 1024 * 1024, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    let bytes = 0, timedOut = false, failure = null;
    const timeoutId = timeout > 0 ? setTimeout(() => { timedOut = true; child.kill(); }, timeout) : null;
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBuffer && !failure) { failure = new Error("hc connect output exceeded the limit"); child.kill(); }
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE" && !failure) failure = error; });
    child.once("error", (error) => {
      if (timeoutId) clearTimeout(timeoutId);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (timeoutId) clearTimeout(timeoutId);
      if (failure) { reject(failure); return; }
      if (timedOut) { reject(new Error("hc connect timed out")); return; }
      resolve({
        code: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    child.stdin.end(input);
  });
}

/** Read the app-owned layout document through hc connect, without a shell or temp file. */
export async function readHerdrLayout(appHome, { runInput = runWithInput } = {}) {
  if (typeof appHome !== "string" || !appHome) throw new TypeError("appHome is required");
  const config = await readJson(path.join(appHome, "mods", "chat", "config.json"));
  const request = JSON.stringify({ jsonrpc: "2.0", id: LAYOUT_DOC_ID, method: "doc.get", params: { name: "herdr-app" } });
  const result = await runInput(config?.hc || "hc", ["connect"], `${LAYOUT_HELLO}\n${request}\n`);
  if (result?.code !== 0) throw new Error((result?.stderr || result?.stdout || "hc connect failed").trim());
  const response = String(result.stdout ?? "").trim().split("\n").map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).find((value) => value?.id === LAYOUT_DOC_ID);
  if (!response) throw new Error("the layout document returned no answer");
  if (response.error) throw new Error(response.error.message ?? "the layout document could not be read");
  const value = response.result?.value;
  if (!Array.isArray(value?.spaces)) throw new Error("the layout document is not ready");
  return value;
}

async function defaultRun(command, args, options) {
  const result = await execFile(command, args, { encoding: "utf8", timeout: 10000, maxBuffer: 256 * 1024, ...options });
  return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function codexSessionMetaId(file) {
  if (typeof file !== "string" || !file.endsWith(".jsonl")) return null;
  let handle;
  try {
    handle = await fs.open(file, "r");
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.includes("session_meta")) continue;
      try {
        const event = JSON.parse(line);
        if (event?.type === "session_meta" && typeof event.payload?.id === "string" && event.payload.id) return event.payload.id;
      } catch {}
    }
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
  return null;
}

function explicitAntigravitySession(terminal, label) {
  for (const value of [label, terminal?.labels?.["herdr-chat.session"]]) {
    const sessionId = providerSessionId("agy", value);
    if (sessionId) return sessionId;
  }
  for (const argv of [terminal?.foreground?.argv, terminal?.argv]) {
    if (!Array.isArray(argv)) continue;
    const direct = argv.find((value) => typeof value === "string" && value.startsWith("--conversation="));
    const index = argv.indexOf("--conversation");
    const reference = direct?.slice("--conversation=".length) ?? (index >= 0 ? argv[index + 1] : null);
    const sessionId = providerSessionId("agy", reference);
    if (sessionId) return sessionId;
  }
  return null;
}

async function normalizedPath(value) {
  if (typeof value !== "string" || !value) return null;
  try { return await fs.realpath(value); } catch { return path.resolve(value); }
}

async function cachedAntigravityId(profileRoot, cwd) {
  const map = await readJson(path.join(profileRoot, "cache", "last_conversations.json"));
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const target = await normalizedPath(cwd);
  if (!target) return null;
  const matches = new Set();
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== "string" || await normalizedPath(key) !== target) continue;
    const id = providerSessionId("agy", value);
    if (id) matches.add(id);
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

async function antigravityDatabaseCandidates(output, geminiRoot) {
  const prefix = path.resolve(geminiRoot) + path.sep;
  const marker = `${path.sep}conversations${path.sep}`;
  const candidates = new Map();
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (!line.startsWith("n")) continue;
    const file = line.slice(1);
    if (!file.startsWith(prefix)) continue;
    const index = file.lastIndexOf(marker);
    const match = index >= 0 ? /^([0-9a-f-]{16,})\.db$/i.exec(file.slice(index + marker.length)) : null;
    if (!match) continue;
    try {
      if (!(await fs.stat(file)).isFile()) continue;
    } catch {
      continue;
    }
    candidates.set(file, { id: match[1], profileRoot: file.slice(0, index) });
  }
  return [...candidates.values()];
}

async function lookupAntigravitySession({ terminal, cwd, label, home, runCommand }) {
  const explicit = explicitAntigravitySession(terminal, label);
  if (explicit) return { sessionId: explicit };

  const pids = [...new Set([terminal?.foreground?.pid, terminal?.pid]
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (!pids.length) return null;

  let result;
  try { result = await runCommand("lsof", ["-Fn", "-p", pids.join(",")]); } catch { return null; }
  if (result?.code !== 0) return null;
  const candidates = await antigravityDatabaseCandidates(result.stdout, path.join(home, ".gemini"));
  if (!candidates.length) return null;

  const candidateKeys = new Set(candidates.map(({ id, profileRoot }) => JSON.stringify([profileRoot, id])));
  if (candidateKeys.size === 1) return { sessionId: candidates[0].id };

  const cwdMatches = new Set();
  for (const profileRoot of new Set(candidates.map(({ profileRoot }) => profileRoot))) {
    const id = await cachedAntigravityId(profileRoot, cwd);
    if (id && candidateKeys.has(JSON.stringify([profileRoot, id]))) cwdMatches.add(JSON.stringify([profileRoot, id]));
  }
  if (cwdMatches.size !== 1) return null;
  return { sessionId: JSON.parse(cwdMatches.values().next().value)[1] };
}

/** Ask the installed chat host to associate a live terminal with its provider session. */
export async function lookupTuiSession({ appHome, provider, terminal, cwd, label = null, home = os.homedir(), runCommand = defaultRun } = {}) {
  if (typeof appHome !== "string" || !appHome || typeof provider !== "string" || !provider || !terminal || typeof cwd !== "string" || !cwd) return null;
  if (["agy", "antigravity"].includes(provider.toLowerCase())) return lookupAntigravitySession({ terminal, cwd, label, home, runCommand });
  const config = await readJson(path.join(appHome, "mods", "chat", "config.json"));
  if (!config || typeof config.host !== "string" || !config.host) return null;
  const terminalView = {
    pid: Number(terminal.pid) || undefined,
    argv: Array.isArray(terminal.argv) ? terminal.argv : [],
    foreground: terminal.foreground ? {
      pid: Number(terminal.foreground.pid) || undefined,
      argv: Array.isArray(terminal.foreground.argv) ? terminal.foreground.argv : [],
    } : undefined,
  };
  const args = ["tui-session", "--provider", provider, "--terminal", JSON.stringify(terminalView), "--cwd", cwd];
  if (label) args.push("--label", label);
  const env = {
    ...process.env,
    HERDR_APP_HOME: appHome,
    ...(config.hc ? { HERDR_CHAT_HC: config.hc } : {}),
    ...(config.node ? { HERDR_CHAT_NODE: config.node } : {}),
  };
  let result;
  try {
    if (/\.mjs$/i.test(config.host)) {
      result = await runCommand(config.node || "node", [config.host, ...args], { env });
    } else {
      result = await runCommand("/usr/bin/env", [config.host, ...args], { env });
    }
  } catch {
    return null;
  }
  if (result?.code !== 0) return null;
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { return null; }
  if (typeof parsed?.session !== "string" || !parsed.session) return null;
  const sessionId = provider.toLowerCase() === "codex"
    ? await codexSessionMetaId(parsed.session) ?? providerSessionId(provider, parsed.session)
    : providerSessionId(provider, parsed.session);
  if (!sessionId) return null;
  return {
    sessionId,
    ...(Number.isSafeInteger(Number(parsed.pid)) && Number(parsed.pid) > 0 ? { pid: Number(parsed.pid) } : {}),
    ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
    ...(typeof parsed.thinking === "string" ? { thinking: parsed.thinking } : {}),
    ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
  };
}

function parseJson(value, label) {
  try { return JSON.parse(value); } catch { throw new Error(`${label} must be JSON`); }
}

export async function main(argv = process.argv.slice(2)) {
  const [operation, ...args] = argv;
  if (operation === "providers") {
    process.stdout.write(`${JSON.stringify(await providerRecords(args[0]))}\n`);
    return;
  }
  if (operation === "read") {
    const snapshot = await readWorkspaceState(args[0]);
    process.stdout.write(`${JSON.stringify(snapshot)}\n`);
    return;
  }
  if (operation === "write") {
    const result = await writeWorkspaceState(args[0], parseJson(args[1] ?? "", "snapshot"));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (operation === "consume") {
    const result = await consumeWorkspaceState(args[0], parseJson(args[1] ?? "[]", "keys"));
    process.stdout.write(`${JSON.stringify(result.snapshot)}\n`);
    return;
  }
  if (operation === "layout") {
    process.stdout.write(`${JSON.stringify(await readHerdrLayout(args[0]))}\n`);
    return;
  }
  if (operation === "command") {
    const pane = parseJson(args[0] ?? "", "pane");
    const options = args[1] ? parseJson(args[1], "options") : {};
    if (!Array.isArray(options.providerRegistry)) {
      options.providerRegistry = await providerRecords(options.appHome, { resolveCommands: Boolean(options.appHome) });
    }
    if (await myflickerFileResume(pane, options.providerRegistry, options.appHome)) {
      options.providerRegistry = fileReferenceRegistry(options.providerRegistry);
    }
    process.stdout.write(`${JSON.stringify(restoreCommand(pane, options))}\n`);
    return;
  }
  if (operation === "tui-session") {
    const terminal = parseJson(args[2] ?? "", "terminal");
    const result = await lookupTuiSession({ appHome: args[0], provider: args[1], terminal, cwd: args[3], label: args[4] ?? null });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error("usage: state-cli.mjs providers <appHome> | read <appHome> | write <appHome> <snapshot-json> | consume <appHome> <keys-json> | layout <appHome> | command <pane-json> [options-json] | tui-session <appHome> <provider> <terminal-json> <cwd> [label]");
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(thisFile).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

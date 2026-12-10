#!/usr/bin/env node

import { execFile as nodeExecFile } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readHerdrLayout, runWithInput } from "../wb-session-restore/state-cli.mjs";
import { providerForTerminal, providerSessionId } from "../wb-session-restore/state.js";

const execFile = promisify(nodeExecFile);
const APP_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_READ_TIMEOUT_MS = 900;
const DEFAULT_TUI_TIMEOUT_MS = 1200;
const MAX_CONCURRENCY = 5;
const READ_LINES = 40;
const MAX_OUTPUT_CHARS = 18_000;
const MAX_SNIPPET_CHARS = 200;

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;
const nonempty = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
const clamp = (value, min, max, fallback) => Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;

async function command(name, args, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, maxBuffer = 1024 * 1024 } = {}) {
  try {
    const result = await execFile(name, args, {
      encoding: "utf8",
      env,
      timeout: Math.max(1, timeoutMs),
      maxBuffer,
      windowsHide: true,
    });
    return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : String(error?.message ?? error ?? ""),
      timedOut: Boolean(error?.killed || error?.signal === "SIGTERM" || error?.signal === "SIGKILL"),
    };
  }
}

async function jsonCommand(name, args, options) {
  const result = await command(name, args, options);
  if (result.code !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

async function mapLimit(items, limit, fn) {
  const output = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (next < items.length) {
      const index = next++;
      try { output[index] = await fn(items[index], index); } catch { output[index] = null; }
    }
  }));
  return output;
}

async function providerModule(name, appHome) {
  const installed = path.join(appHome, "data", "quartz", "providers", `${name}.mjs`);
  try {
    await fs.access(installed);
    return import(pathToFileURL(installed).href);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return import(new URL(`../../runtime/providers/${name}.mjs`, import.meta.url).href);
}

async function providerRecords(appHome) {
  try {
    const registry = await providerModule("registry", appHome);
    return registry.loadProviderRegistry({ appHome });
  } catch {
    return [];
  }
}

function normalizeProvider(value, providers) {
  const raw = nonempty(value);
  if (!raw) return null;
  return providerForTerminal({ provider: raw }, providers) ?? raw.toLowerCase();
}

function parseCommandArgs(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  if (typeof value !== "string") return [];
  return [...value.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g)]
    .map((match) => (match[1] ?? match[2] ?? match[3]).replace(/\\(["'\\])/g, "$1"));
}

function argumentValue(argv, option) {
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === option) return typeof argv[index + 1] === "string" ? argv[index + 1] : null;
    if (typeof value === "string" && value.startsWith(`${option}=`)) return value.slice(option.length + 1) || null;
  }
  return null;
}

function sessionFromArgv(provider, terminal, providers) {
  const record = providers.find((entry) => entry.id === provider);
  const template = Array.isArray(record?.tuiResumeArgs) ? record.tuiResumeArgs : [];
  const placeholder = template.includes("{ref}") ? "{ref}" : "{id}";
  const marker = template.indexOf(placeholder);
  const prefix = marker > 0 ? template.slice(0, marker) : [];
  const commands = [terminal?.foreground?.argv, terminal?.argv].map(parseCommandArgs).filter((args) => args.length);
  const option = [...prefix].reverse().find((value) => value.startsWith("-"));
  for (const argv of commands) {
    let ref = option ? argumentValue(argv, option) : null;
    if (!ref && prefix.length) {
      const index = argv.indexOf(prefix.at(-1));
      if (index >= 0) ref = argv.slice(index + 1).find((value) => value && !value.startsWith("-")) ?? null;
    }
    if (!ref) continue;
    const sessionId = providerSessionId(provider, ref, providers);
    if (!sessionId) continue;
    const sessionFile = record?.history?.driver === "myflicker-jsonl"
      && (ref.startsWith("/") || /^[A-Za-z]:[\\/]/.test(ref)) && /\.jsonl$/i.test(ref)
      ? ref
      : null;
    return { sessionId, ...(sessionFile ? { sessionRef: sessionFile } : {}), ...(sessionFile ? { sessionFile } : {}) };
  }
  return null;
}

async function readChatRecord(appHome, chatId, address) {
  const id = nonempty(chatId);
  if (!id || /[\\/\0]/.test(id) || id === "." || id === "..") return null;
  try {
    const value = object(JSON.parse(await fs.readFile(path.join(appHome, "data", "herdr-chat", "chats", `${id}.json`), "utf8")));
    return value?.terminal === address ? value : null;
  } catch {
    return null;
  }
}

async function chatIdentity({ terminal, info, appHome, providers, inferredProvider }) {
  const labels = object(info?.labels) ?? object(terminal?.labels) ?? {};
  const chat = await readChatRecord(appHome, labels["herdr-chat.chat"], terminal.address);
  if (!chat) return null;
  const provider = normalizeProvider(chat.provider ?? labels["herdr-chat.provider"] ?? inferredProvider, providers);
  if (!provider) return null;
  const sessionRef = nonempty(chat.sessionFile ?? chat.sessionRef);
  const sessionId = nonempty(chat.sessionId) ?? (sessionRef ? providerSessionId(provider, sessionRef, providers) : null);
  return {
    provider,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionRef ? { sessionRef, sessionFile: sessionRef } : {}),
    chatId: nonempty(labels["herdr-chat.chat"]),
    isChat: true,
  };
}

function terminalCwd(terminal, info) {
  return nonempty(info?.foreground?.cwd) ?? nonempty(info?.cwd)
    ?? nonempty(terminal?.foreground?.cwd) ?? nonempty(terminal?.cwd);
}

function placementMap(value) {
  const result = new Map();
  for (const space of Array.isArray(value?.spaces) ? value.spaces : []) {
    for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
      for (const terminal of Array.isArray(tab?.terminals) ? tab.terminals : []) {
        const address = nonempty(terminal?.terminal);
        if (!address) continue;
        result.set(address, {
          space: nonempty(space.name) ?? nonempty(space.id) ?? "",
          spaceId: nonempty(space.id),
          tab: nonempty(tab.name) ?? nonempty(tab.id) ?? "",
          tabId: nonempty(tab.id),
          pane: nonempty(terminal.pane),
          placementStatus: nonempty(terminal.status),
          app: nonempty(terminal.app),
          activeSpace: space.active === true,
          activeTab: tab.active === true,
        });
      }
    }
  }
  return result;
}

function chatPlacementMap(layout, appTree) {
  const result = new Map();
  const appSpaces = Array.isArray(appTree?.spaces) ? appTree.spaces : [];
  for (const space of Array.isArray(layout?.spaces) ? layout.spaces : []) {
    for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
      const nodes = [tab.root].filter(Boolean);
      while (nodes.length) {
        const node = nodes.pop();
        if (!object(node)) continue;
        const content = object(node.content) ?? {};
        const chatId = content.mod === "chat" ? nonempty(content.props?.chat) : null;
        if (chatId) {
          const displaySpace = appSpaces.find((entry) => entry.id === space.id);
          const displayTab = displaySpace?.tabs?.find((entry) => entry.id === tab.id);
          result.set(chatId, {
            space: nonempty(displaySpace?.name) ?? nonempty(space.name) ?? nonempty(space.id) ?? "",
            spaceId: nonempty(space.id),
            tab: nonempty(displayTab?.name) ?? nonempty(tab.name) ?? nonempty(tab.id) ?? "",
            tabId: nonempty(tab.id),
            pane: nonempty(node.id),
            activeSpace: displaySpace?.active === true,
            activeTab: displayTab?.active === true,
          });
        }
        if (Array.isArray(node.children)) nodes.push(...node.children);
      }
    }
  }
  return result;
}

const isNoisyHostTitle = (value) => /^herdr-chat-host\b/i.test(value) || /^[^\s@]+@[^\s:]+:(?:~|\/)/.test(value);
const isGenericShellName = (value) => /^(?:zsh|bash|fish|sh|tcsh|csh|terminal)$/i.test(value);

function shortShellTitle(value) {
  const match = /^[^\s@]+@[^\s:]+:(.+)$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const raw = match[1].trim().replace(/\/+$/, "");
  if (!raw || raw === "~") return "~";
  const parts = raw.split("/").filter(Boolean);
  if (!parts.length) return "/";
  return parts.slice(-2).join("/");
}

function cleanLiveTitle({ info, listed, placement, provider }) {
  const infoTitle = nonempty(info?.title);
  if (infoTitle && !isNoisyHostTitle(infoTitle)) return infoTitle;
  const listedTitle = nonempty(listed?.title);
  if (listedTitle && !isNoisyHostTitle(listedTitle)) return listedTitle;
  const tabName = nonempty(placement?.tab);
  if (tabName && !isGenericShellName(tabName)) return tabName;
  const shortShell = shortShellTitle(infoTitle ?? listedTitle ?? "");
  if (shortShell) return shortShell;
  return tabName ?? nonempty(placement?.space) ?? nonempty(listed?.agent) ?? provider ?? "";
}

function composeRow({ listed, info, placement, provider, identity = null, output = "", index = 0 }) {
  const labels = object(info?.labels) ?? object(listed?.labels) ?? {};
  const title = cleanLiveTitle({ info, listed, placement, provider });
  const space = placement?.space || nonempty(labels["herdr.space"]) || "";
  const tab = placement?.tab || nonempty(labels["herdr.tab"]) || "";
  const cwd = terminalCwd(listed, info);
  const sessionId = identity?.sessionId ?? null;
  const sessionRef = identity?.sessionRef ?? null;
  const status = placement?.placementStatus ?? nonempty(info?.status) ?? nonempty(listed?.status) ?? "";
  const statusMs = Number.isFinite(info?.status_ms) ? info.status_ms : Number.isFinite(listed?.status_ms) ? listed.status_ms : 0;
  const createdMs = Number.isFinite(info?.created_ms) ? info.created_ms : Number.isFinite(listed?.created_ms) ? listed.created_ms : 0;
  const turn = Number.isFinite(info?.turn) ? info.turn : Number.isFinite(listed?.turn) ? listed.turn : 0;
  return {
    addr: listed.address,
    space,
    ...(placement?.spaceId ? { spaceId: placement.spaceId } : {}),
    tab,
    ...(placement?.tabId ? { tabId: placement.tabId } : {}),
    ...(placement?.pane ? { pane: placement.pane } : {}),
    agent: provider ?? nonempty(placement?.app) ?? nonempty(listed.agent) ?? "",
    ...(provider ? { provider } : {}),
    ...(cwd ? { cwd } : {}),
    title,
    snippet: "",
    output,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionRef ? { sessionRef } : {}),
    ...(identity?.chatId ? { chatId: identity.chatId } : {}),
    ...(identity?.chatId ? { chat: identity.chatId } : {}),
    ...(identity?.sessionFile ? { sessionFile: identity.sessionFile } : {}),
    ...(identity?.isChat ? { isChat: true } : {}),
    state: nonempty(info?.state) ?? nonempty(listed.state) ?? "",
    status,
    turn,
    updatedAt: statusMs || createdMs || null,
    activeSpace: placement?.activeSpace === true,
    activeTab: placement?.activeTab === true,
    _statusRank: /blocked|wait|input|prompt/i.test(status) ? 3
      : /work|busy|run|process|think/i.test(status) ? 2
        : /done/i.test(status) ? 1
          : /idle|ready/i.test(status) ? 0 : 1,
    _statusMs: statusMs,
    _createdMs: createdMs,
    _index: index,
  };
}

function identityFor(row) {
  if (row.provider && (row.sessionId || row.sessionRef)) {
    const keys = [];
    if (row.sessionId) keys.push(`id:${row.provider}:${row.sessionId}`);
    if (row.sessionRef) keys.push(`ref:${row.provider}:${row.sessionRef}`);
    return keys;
  }
  return [];
}

function excludeParts(exclude) {
  if (exclude == null) return [];
  if (typeof exclude === "string") return exclude.split(",").map((part) => part.trim()).filter(Boolean);
  if (Array.isArray(exclude)) return exclude.flatMap(excludeParts);
  const value = object(exclude);
  if (!value) return [];
  return [value];
}

function excludedRow(row, exclusions) {
  const keys = identityFor(row);
  return exclusions.some((value) => {
    if (typeof value === "string") return value === row.addr || keys.includes(value);
    if (value.addr && value.addr === row.addr) return true;
    if (value.provider && value.sessionId && row.provider === value.provider && row.sessionId === value.sessionId) return true;
    if (value.provider && value.sessionRef && row.provider === value.provider && row.sessionRef === value.sessionRef) return true;
    return false;
  });
}

function excludedIdentityKeys(rows, exclusions) {
  const keys = new Set();
  for (const row of rows) {
    if (excludedRow(row, exclusions)) for (const key of identityFor(row)) keys.add(key);
  }
  return keys;
}

function normalizeText(value) {
  return String(value ?? "").normalize("NFKC").toLocaleLowerCase();
}

function queryScore(row, query) {
  const terms = normalizeText(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return 0;
  const fields = [
    [row.space, 100],
    [row.tab, 95],
    [row.title, 90],
    [row.agent, 80],
    [row.output, 20],
  ].map(([value, weight]) => [normalizeText(value), weight]);
  let total = 0;
  for (const term of terms) {
    const matches = fields.filter(([value]) => value.includes(term));
    if (!matches.length) return -1;
    const [value, weight] = matches[0];
    total += weight + (value === term ? 20 : value.startsWith(term) ? 10 : 0);
  }
  return total;
}

const isNoiseLine = (line) => /^herdr-chat-host\b/i.test(line)
  || /^[─━═┄┈┌┐└┘├┤┬┴┼╭╮╰╯│┃▲▼▸▾•·_\-=*~\s]+$/.test(line);

function snippetFor(output, query) {
  const text = String(output ?? "").trim();
  if (!text) return "";
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const meaningful = lines.filter((line) => !isNoiseLine(line));
  const pool = meaningful.length ? meaningful : lines;
  const terms = normalizeText(query).trim().split(/\s+/).filter(Boolean);
  const matching = terms.length
    ? pool.find((line) => terms.some((term) => normalizeText(line).includes(term)))
      ?? (pool !== lines ? lines.find((line) => terms.some((term) => normalizeText(line).includes(term))) : null)
    : null;
  const line = matching ?? (terms.length ? pool[0] : pool.at(-1));
  if (line.length <= MAX_SNIPPET_CHARS) return line;
  const normalized = normalizeText(line);
  const at = terms.map((term) => normalized.indexOf(term)).filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, Math.min(at - 70, line.length - MAX_SNIPPET_CHARS));
  return `${start > 0 ? "…" : ""}${line.slice(start, start + MAX_SNIPPET_CHARS)}${start + MAX_SNIPPET_CHARS < line.length ? "…" : ""}`;
}

function compareRows(a, b, query) {
  const score = query ? b._score - a._score : 0;
  if (score) return score;
  if (!query && a._statusRank !== b._statusRank) return b._statusRank - a._statusRank;
  if (a._statusMs !== b._statusMs) return b._statusMs - a._statusMs;
  if (a._createdMs !== b._createdMs) return b._createdMs - a._createdMs;
  if (a.turn !== b.turn) return b.turn - a.turn;
  return a._index - b._index;
}

function preferred(a, b) {
  if (a.isChat !== b.isChat) return a.isChat ? a : b;
  if (a._statusRank !== b._statusRank) return a._statusRank > b._statusRank ? a : b;
  if (a._statusMs !== b._statusMs) return a._statusMs > b._statusMs ? a : b;
  return a._index <= b._index ? a : b;
}

function dedupe(rows) {
  const groups = [];
  for (const row of rows) {
    const keys = identityFor(row);
    const matches = groups.filter((group) => keys.some((key) => group.keys.has(key)));
    if (!matches.length) {
      groups.push({ keys: new Set(keys), row });
      continue;
    }
    const primary = matches[0];
    primary.row = preferred(primary.row, row);
    for (const key of keys) primary.keys.add(key);
    for (const other of matches.slice(1)) {
      primary.row = preferred(primary.row, other.row);
      for (const key of other.keys) primary.keys.add(key);
      groups.splice(groups.indexOf(other), 1);
    }
  }
  return groups.map((group) => group.row);
}

function cleanRow(row) {
  const { _statusRank, _statusMs, _createdMs, _index, _score, ...value } = row;
  return value;
}

async function readWorkspace({ env, timeoutMs }) {
  const [listResult, spaces] = await Promise.all([
    command("hc", ["ls", "--json"], { env, timeoutMs }),
    jsonCommand("herdr-app", ["ls"], { env, timeoutMs }),
  ]);
  if (listResult.code !== 0) throw new Error(`hc ls --json failed: ${listResult.stderr.trim() || "terminal list unavailable"}`);
  let list;
  try { list = JSON.parse(listResult.stdout); } catch { throw new Error("hc ls --json returned invalid JSON"); }
  if (!Array.isArray(list?.terminals)) throw new Error("hc ls --json returned no terminals list");
  return {
    terminals: list.terminals.filter((terminal) => nonempty(terminal?.address) && terminal.state === "live"),
    placements: placementMap(spaces),
    appTree: spaces,
  };
}

async function readInfo(listed, env, timeoutMs) {
  return jsonCommand("hc", ["get", listed.address, "--json"], { env, timeoutMs, maxBuffer: 256 * 1024 });
}

async function directIdentity({ listed, info, placement, appHome, providers }) {
  const terminal = { ...listed, ...(info ?? {}), ...(placement?.app ? { app: placement.app } : {}) };
  const detectedProvider = providerForTerminal(terminal, providers);
  const chat = await chatIdentity({ terminal, info, appHome, providers, inferredProvider: detectedProvider });
  if (chat) return chat;
  const provider = detectedProvider
    ?? normalizeProvider(info?.labels?.["herdr-chat.provider"], providers)
    ?? normalizeProvider(placement?.app, providers);
  if (!provider) return null;
  const labels = object(info?.labels) ?? {};
  const labelRef = nonempty(labels["herdr-chat.session"]);
  const labeledId = labelRef ? providerSessionId(provider, labelRef, providers) : null;
  if (labeledId) return { provider, sessionId: labeledId, sessionRef: labelRef };
  const fromArgv = sessionFromArgv(provider, { ...listed, ...(info ?? {}) }, providers);
  return fromArgv ? { provider, ...fromArgv } : { provider };
}

async function collectRows({ env, appHome, providers, timeoutMs, concurrency, stateCliFallback = false, providerFilter = null }) {
  const { terminals, placements, appTree } = await readWorkspace({ env, timeoutMs });
  const listedDetails = await mapLimit(terminals, concurrency, async (listed, index) => {
    const placement = placements.get(listed.address) ?? null;
    const info = await readInfo(listed, env, timeoutMs);
    return { listed, info: info ?? {}, placement, index };
  });
  const details = listedDetails.filter(Boolean);
  const hasChats = details.some(({ info }) => nonempty(info?.labels?.["herdr-chat.chat"]));
  let chatPlacements = new Map();
  if (hasChats) {
    try {
      const layout = await readHerdrLayout(appHome, {
        runInput: (name, args, input) => runWithInput(name, args, input, { timeout: timeoutMs, maxBuffer: 256 * 1024, env }),
      });
      chatPlacements = chatPlacementMap(layout, appTree);
    } catch {
      chatPlacements = new Map();
    }
  }
  const rows = [];
  for (const detail of details) {
    const { listed, info, index } = detail;
    let placement = detail.placement;
    const chatId = nonempty(info?.labels?.["herdr-chat.chat"]);
    if (chatId && chatPlacements.has(chatId)) placement = { ...placement, ...chatPlacements.get(chatId) };
    const identity = await directIdentity({ listed, info, placement, appHome, providers });
    const detectedProvider = identity?.provider ?? providerForTerminal({ ...listed, ...info, ...(placement?.app ? { app: placement.app } : {}) }, providers);
    const row = composeRow({ listed, info, placement, provider: detectedProvider, identity, index });
    rows.push({ ...detail, placement, row, identity });
  }
  if (stateCliFallback) {
    const unresolved = rows.filter(({ row, identity }) => row.provider && (!providerFilter || row.provider === providerFilter)
      && !identity?.sessionId && !identity?.sessionRef && !String(row.addr).includes("/"));
    const resolved = await mapLimit(unresolved, Math.min(2, concurrency), async ({ listed, info, placement, row }) => {
      const identity = await resolveTuiIdentity({ listed, info, placement, row, env, appHome, timeoutMs: DEFAULT_TUI_TIMEOUT_MS });
      return identity;
    });
    for (let index = 0; index < unresolved.length; index += 1) {
      const identity = resolved[index];
      if (!identity) continue;
      unresolved[index].identity = identity;
      unresolved[index].row = composeRow({ ...unresolved[index], provider: identity.provider, identity });
    }
  }
  return rows;
}

async function resolveTuiIdentity({ listed, info, placement, row, env, appHome, timeoutMs }) {
  const cwd = terminalCwd(listed, info);
  if (!row.provider || !cwd) return null;
  const modulePath = fileURLToPath(new URL("../wb-session-restore/state-cli.mjs", import.meta.url));
  const terminal = { ...listed, ...info, ...(placement?.app ? { app: placement.app } : {}) };
  const label = nonempty(info?.labels?.["herdr-chat.session"]) ?? "";
  const result = await command(process.execPath, [modulePath, "tui-session", appHome, row.provider, JSON.stringify(terminal), cwd, label], {
    env: { ...env, HERDR_APP_HOME: appHome },
    timeoutMs,
    maxBuffer: 128 * 1024,
  });
  if (result.code !== 0) return null;
  let value;
  try { value = JSON.parse(result.stdout); } catch { return null; }
  const sessionId = nonempty(value?.sessionId);
  const sessionRef = nonempty(value?.sessionFile);
  return sessionId || sessionRef
    ? { provider: row.provider, ...(sessionId ? { sessionId } : {}), ...(sessionRef ? { sessionRef, sessionFile: sessionRef } : {}) }
    : null;
}

function outputText(value) {
  const text = String(value ?? "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > MAX_OUTPUT_CHARS ? text.slice(-MAX_OUTPUT_CHARS) : text;
}

function normalizeExclusions(exclusions) {
  return excludeParts(exclusions);
}

/** Search the current live terminals and their recent screen/scrollback text. */
export async function searchLive({
  query = "",
  exclude = [],
  appHome = process.env.HERDR_APP_HOME || APP_HOME,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  concurrency = MAX_CONCURRENCY,
  lines = READ_LINES,
} = {}) {
  const root = path.resolve(String(appHome));
  const providers = await providerRecords(root);
  const parallel = clamp(concurrency, 1, 12, MAX_CONCURRENCY);
  const historyLines = clamp(lines, 1, 200, READ_LINES);
  const rows = await collectRows({ env, appHome: root, providers, timeoutMs, concurrency: parallel });
  const exclusions = normalizeExclusions(exclude);
  const excludedIdentities = excludedIdentityKeys(rows.map(({ row }) => row), exclusions);
  const readable = rows.filter(({ row }) => !excludedRow(row, exclusions) && !identityFor(row).some((key) => excludedIdentities.has(key)));
  const readings = await mapLimit(readable, parallel, async ({ listed, row }) => {
    const value = await jsonCommand("hc", ["read", listed.address, "--json", "--lines", String(historyLines)], { env, timeoutMs: readTimeoutMs, maxBuffer: 512 * 1024 });
    return outputText(value?.text);
  });
  const textQuery = String(query ?? "").trim();
  const matches = readable.map((entry, index) => {
    const output = readings[index] ?? "";
    const row = { ...entry.row, output, snippet: snippetFor(output, textQuery) };
    const score = queryScore(row, textQuery);
    return score < 0 ? null : { ...row, _score: score };
  }).filter(Boolean);
  const unique = dedupe(matches).sort((a, b) => compareRows(a, b, textQuery));
  return unique.map(cleanRow);
}

function exactMatch(row, provider, sessionId, sessionRef) {
  if (!row.provider || row.provider !== provider) return false;
  return Boolean((sessionId && row.sessionId === sessionId) || (sessionRef && row.sessionRef === sessionRef));
}

/** Find one currently live terminal by a provider's stable session id or reference. */
export async function findLiveExact({
  provider,
  sessionId = null,
  sessionRef = null,
  appHome = process.env.HERDR_APP_HOME || APP_HOME,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = MAX_CONCURRENCY,
} = {}) {
  const rawProvider = nonempty(provider)?.toLowerCase();
  const wantedId = nonempty(sessionId);
  const wantedRef = nonempty(sessionRef);
  if (!rawProvider || (!wantedId && !wantedRef)) return [];
  const root = path.resolve(String(appHome));
  const providers = await providerRecords(root);
  const requestedProvider = normalizeProvider(rawProvider, providers);
  const parallel = clamp(concurrency, 1, 12, MAX_CONCURRENCY);
  const rows = await collectRows({
    env,
    appHome: root,
    providers,
    timeoutMs,
    concurrency: parallel,
    stateCliFallback: true,
    providerFilter: requestedProvider,
  });
  const matches = rows.filter(({ row }) => exactMatch(row, requestedProvider, wantedId, wantedRef));
  if (!matches.length) return [];
  const selected = matches.map(({ row }) => row).sort((a, b) => {
    if (a.isChat !== b.isChat) return a.isChat ? -1 : 1;
    const aRef = wantedRef && a.sessionRef === wantedRef ? 1 : 0;
    const bRef = wantedRef && b.sessionRef === wantedRef ? 1 : 0;
    if (aRef !== bRef) return bRef - aRef;
    return compareRows(a, b, "");
  })[0];
  return [cleanRow({ ...selected, snippet: "", output: "" })];
}

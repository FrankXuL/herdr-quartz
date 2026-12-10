import { createSnapshot, normalizeSnapshot, providerForTerminal, providerSessionId } from "./state.js";

const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && value.length ? value : null;

function unavailable(reason) {
  return { ready: false, reason, snapshot: null, currentSpaces: [], liveTerminals: null };
}

function machineRows(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.machines) ? value.machines : null;
}

function remoteName(address) {
  if (typeof address !== "string") return null;
  const slash = address.indexOf("/");
  return slash > 0 ? address.slice(0, slash) : null;
}

function connected(machine) {
  return machine?.state === "connected";
}

function parseJson(stdout, label) {
  try { return JSON.parse(String(stdout ?? "")); }
  catch { throw new Error(`${label} returned invalid JSON`); }
}

function cliPath(appRoot) {
  return `${appRoot.replace(/[\\/]+$/, "")}/mods/wb-session-restore/state-cli.mjs`;
}

async function runStateCli(api, appRoot, operation, args = []) {
  const result = await api.exec((await api.node) || "node", [cliPath(appRoot), operation, appRoot, ...args]);
  if (result?.code !== 0) throw new Error((result?.stderr || result?.stdout || `${operation} failed`).trim());
  return parseJson(result.stdout, `state-cli ${operation}`);
}

async function readLayoutDoc(api, appRoot) {
  const value = await runStateCli(api, appRoot, "layout");
  if (!Array.isArray(value?.spaces)) throw new Error("the layout document is not ready");
  return value;
}

function layoutByTab(doc) {
  const spaces = new Map();
  for (const space of doc.spaces) {
    const tabs = new Map((Array.isArray(space?.tabs) ? space.tabs : []).filter((tab) => nonempty(tab?.id)).map((tab) => [tab.id, tab]));
    spaces.set(space.id, tabs);
  }
  return spaces;
}

function walkLayout(node, visit) {
  if (!isObject(node)) return;
  visit(node);
  for (const child of Array.isArray(node.children) ? node.children : []) walkLayout(child, visit);
}

function currentLayoutTabs(spaces, doc) {
  const tabsBySpace = layoutByTab(doc);
  const tabs = [];
  for (const space of spaces) {
    const docTabs = tabsBySpace.get(space?.id);
    for (const tab of space.tabs ?? []) {
      const layout = docTabs?.get(tab?.id);
      if (layout?.root) tabs.push({ space, tab, root: layout.root });
    }
  }
  return tabs;
}

function referencedChats(layoutTabs) {
  const chats = new Map();
  for (const { root } of layoutTabs) walkLayout(root, (node) => {
    const content = node.content;
    const chat = content?.mod === "chat" ? nonempty(content.props?.chat) : null;
    if (chat && !chats.has(chat)) chats.set(chat, content.props ?? {});
  });
  return chats;
}

async function readChatRegistries(api, appRoot, references) {
  const chats = {};
  for (const [chat, props] of references) {
    let entry = null;
    if (/^[A-Za-z0-9_-]+$/.test(chat)) {
      const text = await api.readTextFile(`${appRoot.replace(/[\\/]+$/, "")}/data/herdr-chat/chats/${chat}.json`);
      if (text != null && text !== "") {
        entry = parseJson(text, `chat registry ${chat}`);
        if (!isObject(entry)) throw new Error(`chat registry ${chat} is not an object`);
      }
    }
    chats[chat] = { ...props, ...(entry ?? {}) };
  }
  return chats;
}

function sessionFromArgv(provider, terminal, providerRegistry = null) {
  const record = (Array.isArray(providerRegistry) ? providerRegistry : []).find((entry) => entry?.id === provider);
  const template = Array.isArray(record?.tuiResumeArgs) ? record.tuiResumeArgs : [];
  const placeholder = template.includes("{ref}") ? "{ref}" : "{id}";
  const marker = template.indexOf(placeholder);
  const prefix = marker > 0 ? template.slice(0, marker) : [];
  const lists = [terminal?.foreground?.argv, terminal?.argv].filter(Array.isArray);
  const readOption = (argv, options) => {
    for (const option of options) {
      const direct = argv.find((value) => typeof value === "string" && value.startsWith(`${option}=`));
      if (direct) return direct.slice(option.length + 1);
      const index = argv.indexOf(option);
      if (index >= 0 && typeof argv[index + 1] === "string") return argv[index + 1];
    }
    return null;
  };
  for (const argv of lists) {
    const option = [...prefix].reverse().find((value) => value.startsWith("-"));
    let ref = option ? readOption(argv, [option]) : null;
    if (!ref && prefix.length) {
      const index = argv.indexOf(prefix.at(-1));
      if (index >= 0) ref = argv.slice(index + 1).find((value) => typeof value === "string" && value && !value.startsWith("-")) ?? null;
    }
    if (ref) {
      const sessionId = providerSessionId(provider, ref, providerRegistry);
      const sessionFile = record?.history?.driver === "myflicker-jsonl"
        && (ref.startsWith("/") || /^[A-Za-z]:[\\/]/.test(ref)) && /\.jsonl$/i.test(ref)
        ? ref
        : null;
      if (sessionId) return { sessionId, ...(sessionFile ? { sessionFile } : {}) };
    }
  }
  return null;
}

function lookupKey(provider, terminal, cwd, label) {
  return JSON.stringify([
    provider,
    terminal.address,
    terminal.pid ?? null,
    terminal.created_ms ?? null,
    terminal.foreground?.pid ?? null,
    terminal.foreground?.cwd ?? cwd,
    cwd,
    label ?? null,
  ]);
}

async function tuiSession(api, appRoot, provider, terminal, cwd, cache, providerRegistry = null) {
  const label = terminal.labels?.["herdr-chat.session"] ?? null;
  const fromLabel = label ? providerSessionId(provider, label, providerRegistry) : null;
  const fromArgv = sessionFromArgv(provider, terminal, providerRegistry);
  if (fromLabel || fromArgv) return { sessionId: fromLabel ?? fromArgv.sessionId, ...(fromArgv?.sessionFile ? { sessionFile: fromArgv.sessionFile } : {}) };
  // The local chat host cannot inspect a process running on another machine.
  if (remoteName(terminal.address)) return null;
  const key = lookupKey(provider, terminal, cwd, label);
  if (cache.has(key)) {
    try { return await cache.get(key); }
    catch { cache.delete(key); return null; }
  }
  const pending = runStateCli(api, appRoot, "tui-session", [provider, JSON.stringify(terminal), cwd, label ?? ""]);
  cache.set(key, pending);
  try {
    const found = await pending;
    if (provider === "agy" && !found) cache.delete(key);
    else cache.set(key, found);
    return found;
  } catch {
    cache.delete(key);
    return null;
  }
}

function paneTerminal(pane) {
  return nonempty(pane?.terminal) ?? nonempty(pane?.content?.terminal) ?? null;
}

const SHELLS = new Set(["bash", "dash", "fish", "ksh", "nu", "pwsh", "sh", "zsh", "cmd", "powershell"]);

function hasPotentialAgentProcess(terminal) {
  const program = [terminal?.foreground?.argv?.[0], terminal?.argv?.[0], terminal?.foreground?.command, terminal?.program?.command]
    .find((value) => typeof value === "string" && value.trim());
  if (program) {
    const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(program.trim());
    const command = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
    const name = command.split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
    if (!SHELLS.has(name)) return true;
  }
  return Boolean(terminal?.agent || terminal?.provider || terminal?.status?.app || terminal?.program?.key);
}

function savedProcessAddresses(snapshot) {
  const addresses = new Set();
  for (const space of snapshot?.spaces ?? []) for (const tab of space.tabs ?? []) for (const pane of tab.panes ?? []) {
    if (typeof pane?.process?.terminal === "string" && pane.process.terminal) addresses.add(pane.process.terminal);
  }
  return addresses;
}

function processMetadataComplete(terminal) {
  return Object.hasOwn(terminal, "pid") && Object.hasOwn(terminal, "created_ms") && Object.hasOwn(terminal, "foreground");
}

function requiredTerminalAddresses(spaces, layoutTabs, panes, appTerminals, chats, snapshot) {
  const addresses = savedProcessAddresses(snapshot);
  for (const pane of panes) {
    const address = paneTerminal(pane);
    if (address) addresses.add(address);
  }
  for (const space of spaces) for (const tab of space.tabs ?? []) for (const terminal of tab.terminals ?? []) {
    if (typeof terminal?.terminal === "string" && terminal.terminal) addresses.add(terminal.terminal);
  }
  for (const { root } of layoutTabs) walkLayout(root, (node) => {
    if (!node.hidden && typeof node.content?.terminal === "string" && node.content.terminal) addresses.add(node.content.terminal);
  });

  const chatIds = new Set(Object.keys(chats));
  for (const terminal of appTerminals) {
    const labels = terminal?.labels ?? {};
    const chat = labels["herdr-chat.chat"];
    if (chatIds.has(chat) && !labels["herdr-chat.tui"]) {
      if (typeof terminal.address === "string" && terminal.address) addresses.add(terminal.address);
    }
  }
  for (const [chat, entry] of Object.entries(chats)) {
    const address = entry?.terminal;
    if (typeof address !== "string" || !address) continue;
    const candidate = appTerminals.find((terminal) => terminal?.address === address);
    if ((!candidate || candidate.labels?.["herdr-chat.chat"] === chat) && !candidate?.labels?.["herdr-chat.tui"]) addresses.add(address);
  }
  return addresses;
}

function relevantRemoteMachines(spaces, layoutTabs, panes, snapshot) {
  const names = new Set();
  for (const space of spaces) if (nonempty(space?.machine)) names.add(space.machine);
  for (const space of snapshot?.spaces ?? []) if (nonempty(space?.machine)) names.add(space.machine);
  for (const pane of panes) {
    const name = remoteName(paneTerminal(pane));
    if (name) names.add(name);
  }
  for (const address of savedProcessAddresses(snapshot)) {
    const name = remoteName(address);
    if (name) names.add(name);
  }
  for (const { root } of layoutTabs) walkLayout(root, (node) => {
    const name = remoteName(node.content?.terminal);
    if (name) names.add(name);
  });
  return names;
}

function remoteMachinesReady(names, ...sources) {
  for (const source of sources) {
    if (!source) return false;
    for (const name of names) {
      const machine = source.find((row) => row?.name === name);
      if (!connected(machine)) return false;
    }
  }
  return true;
}

async function remoteMachineInventoryReady(api, names, listedMachines) {
  if (!names.size) return true;
  if (Array.isArray(listedMachines)) {
    const matching = listedMachines.filter((row) => names.has(row?.name));
    if (matching.some((row) => !connected(row))) return false;
    if (matching.length === names.size) return true;
  }
  const result = await api.hc(["machine", "ls", "--json"]);
  if (result?.code !== 0) return false;
  const value = parseJson(result.stdout, "hc machine ls --json");
  return isObject(value) && Array.isArray(value.machines) && remoteMachinesReady(names, value.machines);
}

function layoutNodesById(layoutTabs) {
  const nodes = new Map();
  for (const { root } of layoutTabs) walkLayout(root, (node) => {
    if (nonempty(node.id)) nodes.set(node.id, node);
  });
  return nodes;
}

/** Collect a coherent, read-only view of the Herdr workspace and terminal processes. */
export async function captureInventory(api, { savedSnapshot = null, lookupCache = new Map() } = {}) {
  try {
    const appRoot = typeof api.appHome === "function" ? await api.appHome() : api.appHome;
    if (typeof appRoot !== "string" || !appRoot) return unavailable("app-home-unavailable");

    const [machineValue, spacesValue, panesValue, appTerminalsValue] = await Promise.all([
      api.machines(), api.spaces(), api.panes(), api.terminals(),
    ]);
    const appMachines = machineRows(machineValue);
    const spaces = Array.isArray(spacesValue) ? spacesValue : null;
    const panes = Array.isArray(panesValue) ? panesValue : null;
    const appTerminals = Array.isArray(appTerminalsValue) ? appTerminalsValue : [];
    if (!appMachines || !appMachines.some((machine) => machine?.name === null && machine.layout === "ready") || !spaces || !panes) {
      return unavailable("machines-not-ready");
    }

    const listResult = await api.hc(["ls", "--json"]);
    if (listResult?.code !== 0) return unavailable("terminal-list-unavailable");
    const listed = parseJson(listResult.stdout, "hc ls --json");
    if (!isObject(listed) || !Array.isArray(listed.terminals)
      || (Object.hasOwn(listed, "machines") && !Array.isArray(listed.machines))) return unavailable("terminal-list-unavailable");

    const doc = await readLayoutDoc(api, appRoot);
    const tabsBySpace = layoutByTab(doc);
    for (const space of spaces) {
      const docTabs = tabsBySpace.get(space?.id);
      if (!docTabs) return unavailable("layout-not-ready");
      for (const tab of Array.isArray(space.tabs) ? space.tabs : []) {
        if (!docTabs.get(tab?.id)?.root) return unavailable("layout-not-ready");
      }
    }
    const currentTabs = currentLayoutTabs(spaces, doc);

    const references = referencedChats(currentTabs);
    const chats = await readChatRegistries(api, appRoot, references);
    const remoteNames = relevantRemoteMachines(spaces, currentTabs, panes, savedSnapshot);
    if (!await remoteMachineInventoryReady(api, remoteNames, listed.machines)) return unavailable("remote-machine-not-ready");

    const listedByAddress = new Map();
    for (const terminal of listed.terminals) {
      if (typeof terminal?.address === "string" && terminal.address) listedByAddress.set(terminal.address, terminal);
    }
    const appTerminalByAddress = new Map(appTerminals.filter((terminal) => typeof terminal?.address === "string").map((terminal) => [terminal.address, terminal]));
    const neededAddresses = requiredTerminalAddresses(spaces, currentTabs, panes, appTerminals, chats, savedSnapshot);
    const liveTerminals = [];
    const snapshotTerminals = [];
    for (const address of neededAddresses) {
      const listedTerminal = listedByAddress.get(address);
      if (!listedTerminal) continue;
      let info = listedTerminal;
      if (!processMetadataComplete(listedTerminal)) {
        const result = await api.hc(["get", address, "--json"]);
        if (result?.code !== 0) return unavailable("terminal-state-unavailable");
        info = parseJson(result.stdout, `hc get ${address} --json`);
        if (!isObject(info) || typeof info.state !== "string") return unavailable("terminal-state-unavailable");
      }
      const appTerminal = appTerminalByAddress.get(address) ?? {};
      const terminal = { ...appTerminal, ...listedTerminal, ...info, address };
      liveTerminals.push(terminal);
      snapshotTerminals.push(terminal);
    }

    const savedAgent = (savedSnapshot?.spaces ?? []).some((space) =>
      (space.tabs ?? []).some((tab) => (tab.panes ?? []).some((pane) => pane?.kind === "agent")));
    const currentAgent = snapshotTerminals.some(hasPotentialAgentProcess);
    let providerRegistry = Array.isArray(api.providerRegistry) ? api.providerRegistry : null;
    if (!providerRegistry && (savedAgent || currentAgent)) {
      try { providerRegistry = await runStateCli(api, appRoot, "providers"); }
      catch { providerRegistry = null; }
    }

    const terminalByAddress = new Map(snapshotTerminals.map((terminal) => [terminal.address, terminal]));
    const layoutNodes = layoutNodesById(currentTabs);
    const tuiSessions = {};
    const currentPanes = [];
    for (const pane of panes) {
      const content = layoutNodes.get(pane.pane)?.content;
      const address = paneTerminal(pane) ?? nonempty(content?.terminal);
      const terminal = address ? terminalByAddress.get(address) : null;
      const provider = providerForTerminal(terminal, providerRegistry) ?? providerForTerminal(pane, providerRegistry);
      const parentSpace = spaces.find((space) => space.tabs?.some((tab) => tab.id === pane.tab));
      const cwd = terminal?.foreground?.cwd ?? terminal?.cwd ?? pane?.cwd ?? parentSpace?.folder ?? null;
      const session = provider && terminal && cwd
        ? await tuiSession(api, appRoot, provider, terminal, cwd, lookupCache, providerRegistry)
        : null;
      if (address && session) tuiSessions[address] = session;
      currentPanes.push({
        ...pane,
        ...(content?.mod ? { mod: content.mod } : {}),
        ...(content?.props ? { props: content.props } : {}),
        ...(address ? { terminal: address } : {}),
        ...(provider ? { provider } : {}),
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
        ...(session?.sessionFile ? { sessionFile: session.sessionFile } : {}),
      });
    }

    const paneTrees = {};
    const currentSpaces = [];
    for (const space of spaces) {
      const docTabs = tabsBySpace.get(space.id);
      const tabs = (Array.isArray(space.tabs) ? space.tabs : []).map((tab) => {
        const root = docTabs.get(tab.id).root;
        paneTrees[tab.id] = root;
        return {
          ...tab,
          layout: root,
          panes: currentPanes.filter((pane) => pane.tab === tab.id),
        };
      });
      currentSpaces.push({ ...space, tabs });
    }

    const activeSpaceId = spaces.find((space) => space?.active)?.id ?? null;
    const snapshot = normalizeSnapshot(createSnapshot({ spaces, activeSpaceId, paneTrees, panes: currentPanes, terminals: snapshotTerminals, chats, tuiSessions, providerRegistry }), providerRegistry);
    if (!snapshot) return unavailable("snapshot-unavailable");
    return { ready: true, snapshot, currentSpaces, liveTerminals, providerRegistry };
  } catch {
    return unavailable("inventory-read-failed");
  }
}

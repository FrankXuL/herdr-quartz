import { appHome, hc, knownAgents, readTextFile, terminals } from "herdr";
import { openLink } from "./transport.js";
import { Store } from "./store.js";
import { DEFAULT_PROVIDER, MOD, PROVIDERS, message, providerFromAgentKey, providerRegistryReady } from "./util.js";

export const stateDir = () => `${appHome()}/data/herdr-chat`;
export const registryPath = (chat) => `${stateDir()}/chats/${chat}.json`;

async function readJson(path) {
  try {
    return JSON.parse((await readTextFile(path)) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

const DELEGATION_START_MS = 15000;
const DELEGATION_SEND_MS = 90000;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function installedProviders(cfg) {
  const records = await providerRegistryReady();
  const byId = new Map(records.map((provider) => [provider.id, provider]));
  const status = new Map();
  try {
    for (const agent of await knownAgents()) {
      const provider = providerFromAgentKey(agent?.key);
      if (provider) status.set(provider, agent.installed !== false);
    }
  } catch {}
  return PROVIDERS.filter((provider) => {
    const installed = status.get(provider);
    const agent = cfg.agent(provider);
    if (installed === true) return true;
    if (installed === false) return false;
    const record = byId.get(provider);
    if (record?.installed === true || record?.resolvedCommand) return true;
    return Boolean(agent.command);
  });
}

function validChatId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_.-]+$/.test(id);
}

function progressOf(store) {
  const liveTool = [...store.items].reverse().find((item) => item.kind === "tool" && (item.status === "running" || item.status === "pending"));
  if (liveTool) return liveTool.title || liveTool.name || "Running a tool";
  if (store.state.dialog) return "Waiting for approval";
  const assistant = [...store.items].reverse().find((item) => item.kind === "assistant" && item.streaming);
  if (assistant?.text?.trim()) return assistant.text;
  return store.state.phase === "compacting" ? "Compacting" : "Working";
}

function isProviderOutput(item) {
  return item.kind === "assistant" && item.stopReason !== "error"
    || item.kind === "tool"
    || item.kind === "thinking"
    || item.kind === "plan";
}

function isPromptItem(item, run) {
  if (item.kind !== "user" || !["composer", "queued"].includes(item.source)) return false;
  const text = String(item.text ?? "");
  if (text === run.text || run.text.length > 256_000 && text.startsWith(run.text.slice(0, 256_000))) return true;
  if (run.images.length && Number(item.images) > 0) return true;
  return run.text.trimStart().startsWith("/") && Boolean(text);
}

function runError(run, stateError, fallback) {
  return run.assistantError || (typeof stateError === "string" && stateError.trim() ? stateError : null) || run.lastError || fallback;
}

/** #2 only disconnects this client; parent Chat close cleans up its host in #3 per ADR-0001. */
class DelegatedHost {
  constructor({ cx, connection, onUpdate }) {
    this.cx = cx;
    this.connection = connection;
    this.onUpdate = onUpdate;
    this.store = new Store();
    this.closed = false;
    this.stopRequested = false;
    this.run = null;
  }

  record(rec) {
    const beforePhase = this.store.state.phase;
    if (rec.t === "snapshot") this.store.snapshot(rec);
    else if (rec.t === "patch") {
      if (!this.store.patch(rec)) {
        this.connection.resync();
        return;
      }
    } else if (rec.t === "bye" && this.run && !this.run.terminal) {
      if (this.run.accepted) this.finish("stopped", null);
      else this.rejectSend(this.run, new Error("The delegated host exited before accepting the prompt"));
      return;
    }
    if (rec.t !== "snapshot" && rec.t !== "patch") return;

    const run = this.run;
    if (!run || run.terminal || !run.baseIds) return;
    const upserts = rec.t === "snapshot" ? rec.items ?? [] : rec.upsert ?? [];
    for (const item of upserts) {
      if (!run.baseIds.has(item.id) && isPromptItem(item, run)) run.promptIds.add(item.id);
    }
    if (rec.t === "snapshot") {
      const ids = new Set(this.store.items.map((item) => item.id));
      for (const id of run.promptIds) {
        if (!run.accepted && !ids.has(id)) {
          this.rejectSend(run, new Error("The delegated agent returned the prompt without accepting it"));
          break;
        }
      }
    }
    for (const id of rec.t === "patch" ? rec.remove ?? [] : []) {
      if (!run.accepted && run.promptIds.has(id)) {
        this.rejectSend(run, new Error("The delegated agent returned the prompt without accepting it"));
        break;
      }
    }
    if (run.terminal || run.rejection) return;
    for (const item of upserts) {
      if (run.baseIds.has(item.id)) continue;
      if (item.kind === "notice" && item.level === "error") run.lastError = item.text || "The delegated agent reported an error";
      if (item.kind === "assistant" && item.stopReason === "error") {
        const detail = typeof item.error === "string" && item.error.trim() ? item.error.trim() : null;
        if (detail) run.assistantError = detail;
        run.lastError = detail || run.lastError || "The delegated agent failed during its turn";
      }
      // The host's initial composer row and `working` phase are optimistic. A
      // user echo is not enough either: Antigravity emits it before session/prompt.
      // New provider output is the first wire-level evidence that a pending send
      // was accepted; error-only assistant rows must not turn a rejection into one.
      if (isProviderOutput(item)) this.acceptPending(run);
    }
    this.maybeFinish(beforePhase);
    if (run.completionPending && run.accepted) this.queueFinish(run);
    if (run.accepted && !run.terminal) this.updateProgress(run);
  }

  rejectSend(run, error) {
    if (run.terminal) return;
    if (run.accepted) {
      if (!this.closed) this.finish("failed", run.assistantError || message(error));
      return;
    }
    run.rejection ??= error instanceof Error ? error : new Error(String(error));
    run.terminal = true;
    run.acceptance.reject(run.rejection);
  }

  maybeFinish(beforePhase) {
    const run = this.run;
    if (!run || run.terminal || this.stopRequested || run.rejection) return;
    const phase = this.store.state.phase;
    const busy = phase === "working" || phase === "compacting";
    if (busy) run.sawWorking = true;
    if (phase === "error" || this.store.state.error) {
      const error = runError(run, this.store.state.error, "The delegated agent failed to start");
      if (run.accepted) this.finish("failed", error);
      else this.rejectSend(run, new Error(error));
      return;
    }
    if (phase === "exited") {
      const error = runError(run, null, "The delegated agent exited before completing its turn");
      if (run.accepted) this.finish("failed", error);
      else this.rejectSend(run, new Error(runError(run, null, "The delegated agent exited before accepting the prompt")));
      return;
    }
    if (!busy && run.sawWorking && (phase === "idle" || beforePhase === "working" || beforePhase === "compacting")) {
      run.completionPending = true;
      if (run.accepted) this.queueFinish(run);
      else this.rejectSend(run, new Error(runError(run, null, "The delegated agent ended its turn before confirming the prompt")));
    }
  }

  async send({ text, images = [] }) {
    if (this.closed) throw new NotTaken("delegated host client is closed");
    if (this.run) throw new Error("This delegated chat already has a run");
    text = String(text ?? "");
    images = Array.isArray(images) ? images.map(String) : [];
    if (!text.trim() && !images.length) throw new Error("Nothing to send");
    const acceptance = deferred();
    acceptance.promise.catch(() => {});
    const run = this.run = {
      baseIds: null, promptIds: new Set(),
      text, images,
      accepted: false, sawWorking: false, completionPending: false,
      rejection: null, terminal: false, acceptance,
      lastError: null, assistantError: null, lastProgress: null, finishQueued: false,
    };
    const copies = [];
    try {
      for (const path of images) {
        const attached = await this.connection.req("attach_image", { path }, { timeout: 30000 });
        if (typeof attached.path !== "string" || !attached.path) throw new Error(`Could not attach image ${path}`);
        copies.push(attached.path);
        if (this.stopRequested) {
          await this.detachUnused(copies);
          return { disposition: "stopped" };
        }
      }
      // Ignore host activity while images attach. Only items new relative to this
      // send boundary can confirm that this prompt was accepted.
      run.baseIds = new Set(this.store.items.map((item) => item.id));
      const data = await this.connection.req("send", { text, images: copies }, { timeout: DELEGATION_SEND_MS });
      if (run.rejection) throw run.rejection;
      if (data.disposition === "pending") {
        await run.acceptance.promise;
        return data;
      }
      this.accept(run, data.disposition);
      return data;
    } catch (error) {
      if (error instanceof NotTaken || run.rejection) {
        if (!run.terminal) run.terminal = true;
        await this.detachUnused(copies);
        throw error instanceof NotTaken ? error : run.rejection;
      }
      if (run.accepted) {
        if (!run.terminal) this.finish("failed", run.assistantError || message(error));
        return { disposition: "pending" };
      }
      if (this.stopRequested) await this.detachUnused(copies);
      throw error;
    }
  }

  accept(run, disposition) {
    if (run.terminal) return;
    if (disposition === "handled") {
      run.accepted = true;
      run.acceptance.resolve();
      this.finish("completed", null);
      return;
    }
    this.acceptPending(run);
    if (run.completionPending) this.queueFinish(run);
    else if (run.accepted && !run.terminal) this.updateProgress(run);
  }

  acceptPending(run) {
    if (run.terminal || run.accepted || run.rejection) return;
    run.accepted = true;
    this.publishRunning(run);
    run.acceptance.resolve();
    if (run.completionPending) this.queueFinish(run);
  }

  publishRunning(run) {
    const progress = progressOf(this.store) || "Working";
    run.lastProgress = progress;
    this.onUpdate?.({ status: "running", progress });
  }

  updateProgress(run, fallback = null) {
    const progress = progressOf(this.store) || fallback || "Working";
    if (run.lastProgress === progress) return;
    run.lastProgress = progress;
    this.onUpdate?.({ progress });
  }

  queueFinish(run) {
    if (run.finishQueued || run.terminal) return;
    run.finishQueued = true;
    this.cx.spawn(async (cx) => {
      await cx.sleep(50);
      run.finishQueued = false;
      if (this.closed || run.terminal || !run.accepted || !run.completionPending || this.stopRequested) return;
      if (run.lastError) {
        this.finish("failed", run.assistantError || run.lastError);
        return;
      }
      const final = [...this.store.items].reverse().find((item) => item.kind === "assistant" && !item.streaming);
      this.finish("completed", final?.text ?? null);
    });
  }

  finish(status, value) {
    const run = this.run;
    if (!run || run.terminal) return;
    run.terminal = true;
    if (status === "failed") this.onUpdate?.({ status, error: value ?? "The delegated agent failed" });
    else this.onUpdate?.({ status, result: value });
  }

  async detachUnused(paths) {
    for (const path of paths) {
      const used = this.store.items.some((item) => item.imagePaths?.includes(path)
        || (Array.isArray(item.images) && item.images.includes(path)));
      if (!used) await this.connection.req("detach_image", { path }, { timeout: 5000 }).catch(() => {});
    }
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopRequested = true;
    this.stopPromise = this.connection.req("abort", {}, { timeout: 30000 }).then((result) => {
      if (this.run && !this.run.terminal) {
        if (this.run.accepted) this.finish("stopped", null);
        else {
          this.run.terminal = true;
          this.run.acceptance.resolve(); // The controller records Stopped after this ACK.
        }
      }
      return result;
    }).catch((error) => {
      this.stopRequested = false;
      this.stopPromise = null;
      throw error;
    });
    return this.stopPromise;
  }

  connectionChanged() {
    const run = this.run;
    if (!run || run.terminal || this.stopRequested) return;
    if (this.connection.status === "reconnecting" && !run.accepted) this.rejectSend(run, new Error("The delegated host disconnected before accepting the prompt"));
    else if (this.connection.status === "stopped" && run.accepted) this.finish("stopped", null);
    else if (this.connection.status === "failed" && run.accepted) this.finish("failed", this.connection.error || "The delegated host failed");
    else if (this.connection.status === "stopped" || this.connection.status === "failed") {
      this.rejectSend(run, new Error(this.connection.error || "The delegated host stopped before accepting the prompt"));
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.run && !this.run.terminal) this.rejectSend(this.run, new NotTaken("delegated host client is closed"));
    this.connection.close();
  }
}

/** The client-side boundary used by DelegationController. */
export function delegationAdapter({ cx, cwd, parentTerminal }) {
  const listProviders = async () => installedProviders(await readConfig());
  const parentAddress = async () => {
    for (let i = 0; i < DELEGATION_START_MS / 100; i++) {
      const address = typeof parentTerminal === "function" ? parentTerminal() : parentTerminal;
      if (address) return address;
      await cx.sleep(100);
    }
    throw new Error("The primary chat host has not started yet");
  };

  async function startHost({ id, provider, label, onUpdate }) {
    if (!validChatId(id)) throw new Error(`invalid delegated chat id: ${id}`);
    await providerRegistryReady();
    if (!PROVIDERS.includes(provider)) throw new Error(`unknown delegated provider: ${provider}`);
    const hostCwd = typeof cwd === "function" ? cwd() : cwd;
    const parent = await parentAddress();
    const cfg = await readConfig();
    const agent = cfg.agent(provider);
    if (!cfg.host) throw new Error(`mods/${MOD}/config.json has no "host"`);
    const env = { ...agent.env };
    if (cfg.node) env.HERDR_CHAT_NODE = cfg.node;
    if (cfg.hc) env.HERDR_CHAT_HC = cfg.hc;
    const labels = [
      `herdr-chat.chat=${id}`,
      "herdr-chat.role=subagent",
      `herdr-chat.provider=${provider}`,
    ];
    const args = [
      "run", "--bg", "--json", "--keep", "--no-notify", "--parent", parent,
      "--name", id, "--cwd", hostCwd,
      ...labels.flatMap((label) => ["--label", label]),
      "--label", `herdr-chat.session-label=${label || provider}`,
      "--", ...hostArgv(cfg, cfg.host, Object.entries(env).map(([key, value]) => `${key}=${value}`)),
      "serve", "--chat", id, "--cwd", hostCwd, "--state-dir", stateDir(), "--app-home", appHome(), "--provider", provider,
      ...(agent.command ? [`--${provider}`, agent.command] : []),
      ...(agent.args.length ? ["--", ...agent.args] : []),
    ];
    const started = await hc(args);
    if (started.code !== 0) throw new Error(startError((started.stderr || started.stdout).trim(), hostCwd));
    let terminal;
    try { terminal = JSON.parse(started.stdout).address; } catch {}
    if (!terminal) throw new Error("hc run returned no delegated terminal address");

    const startedAt = Date.now();
    let entry = null;
    while (Date.now() - startedAt < DELEGATION_START_MS) {
      entry = await readRegistry(id);
      if (entry?.pid && entry?.port && entry?.token) break;
      await cx.sleep(100);
    }
    if (!entry?.pid || !entry?.port || !entry?.token) {
      await hc(["kill", terminal]).catch(() => {});
      throw new Error("delegated host did not become ready");
    }

    const ready = deferred();
    let host;
    const connection = new Connection({
      chat: id,
      cwd: hostCwd,
      attachOnly: true,
      onRecord: (rec) => {
        host?.record(rec);
        if (rec.t === "snapshot") ready.resolve(rec);
      },
      onChange: () => host?.connectionChanged(),
    });
    host = new DelegatedHost({ cx, connection, onUpdate });
    connection.start(cx);
    let stopWaiting = false;
    try {
      await Promise.race([
        ready.promise,
        (async () => {
          while (!stopWaiting && Date.now() - startedAt < DELEGATION_START_MS) await cx.sleep(100);
          if (!stopWaiting) throw new Error("delegated host connection timed out");
        })(),
      ]);
      return {
        send: (payload) => host.send(payload),
        stop: () => host.stop(),
        close: () => host.close(),
      };
    } catch (error) {
      host.close();
      await hc(["kill", terminal]).catch(() => {});
      throw error;
    } finally {
      stopWaiting = true;
    }
  }

  return { installedProviders: listProviders, now: () => Date.now(), startHost };
}

/** Where the person's settings live (README "Configuration"); install never writes it. */
export const settingsPath = () => `${stateDir()}/settings.json`;

/**
 * What install wrote (mods/chat/config.json: the host, node, hc and each agent
 * it found) with the person's settings over it. One agent's:
 * {command, args, env, tui}, `tui` an argv or null.
 */
export async function readConfig() {
  const cfg = await readJson(`${appHome()}/mods/${MOD}/config.json`);
  const mine = await readJson(settingsPath());
  const list = (v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : null);
  const agent = (id) => {
    const a = mine[id] && typeof mine[id] === "object" ? mine[id] : {};
    return {
      command: typeof a.command === "string" && a.command ? a.command : typeof cfg[id] === "string" ? cfg[id] : null,
      args: list(a.args) ?? [],
      env: { ...(mine.env ?? {}), ...(a.env ?? {}) },
      tui: list(a.tui),
    };
  };
  return { host: cfg.host ?? null, node: cfg.node ?? null, hc: cfg.hc ?? null, version: cfg.version ?? null, build: cfg.build ?? null, installedAt: cfg.installedAt ?? null, agent };
}

export async function readRegistry(chat) {
  try {
    const text = await readTextFile(registryPath(chat));
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// Whether a terminal runs a host (herdr-chat-host, or herdr-chat-subagent for a
// sub-agent; a template runs it as `sh -c '…/herdr-chat-subagent …'`). After
// herdr-core restarts, it brings a kept terminal back as a login shell with
// the same labels: that shell is no host.
const HOST_BIN = /herdr-chat-(host|subagent)\b/;

// The host's argv with NAME=value env first: /usr/bin/env and the sh shim on macOS and Linux;
// on Windows (no sh) the install names bin/herdr-chat-host.mjs, which node runs and which
// takes the NAME=value arguments itself.
export function hostArgv(cfg, host, env = []) {
  return /\.mjs$/.test(host) ? [cfg.node || "node", host, ...env] : ["/usr/bin/env", ...env, host];
}
export function runsHost(t) {
  return !Array.isArray(t.argv) || t.argv.some((a) => HOST_BIN.test(a));
}

// The chat's host: the live terminal its registry names (`terminal`), still
// labelled with the chat (a core restart reuses addresses). A chat has one host
// (host/claim.ts), and only that host writes the registry, so a terminal that
// only carries the chat's label (a second host from before that, one that is
// starting or refusing) is not it. new-chat/update.js pairs them the same way.
export function registeredHost(entry) {
  const a = entry?.terminal;
  return (a && terminals().find((t) => t.address === a && t.state === "live" && runsHost(t) && t.labels?.["herdr-chat.chat"] === entry.chat)) || null;
}

// hc run's error, for the person. The host starts as /usr/bin/env, which is
// always there: "No such file" from the spawn is the folder (a space whose
// worktree was deleted).
export function startError(text, cwd) {
  if (/spawn_failed/.test(text) && /No such file or directory/.test(text)) {
    return `The chat's folder ${cwd} doesn't exist (a deleted worktree?). Open the chat in a space whose folder exists.`;
  }
  return `couldn't start the host: ${text}`;
}

const BACKOFF = [250, 500, 1000, 2000, 2000];
// A host this chat started is pending (none other is started) for START_GRACE after the
// start whatever happened (terminals() lists a new terminal a moment after hc run returns;
// a host that dies at once isn't restarted in a loop), then while its terminal runs a host,
// up to START_MAX: one that never registers (hung) is given up on.
const START_GRACE = 8000;
const START_MAX = 60000;

// A request the host never took: it answered with an error, or it was never sent. (A timeout or a
// dropped link leaves it unknown: the host may have acted on it.)
export class NotTaken extends Error {}

export class Connection {
  // opts: {chat, cwd, attachOnly (never start a host), place: () => ({space, tab}) | null (a host starts only once the chat's tab is known), session, hostEnv, handOver ({pid, model, thinking} | null), onRecord(rec, cx), onChange(cx), log}
  constructor(opts) {
    this.o = opts;
    this.status = "connecting"; // connecting | starting | connected | reconnecting | stopped | failed
    this.error = null;
    this.link = null;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.attempt = 0;
    this.deadlineTimer = null;
    this.entry = null; // the chat's registry entry as of the last connection attempt (hostTerminal)
    this.started = null; // {address, at}: the host this connection started last (address null while hc run is out)
    this.welcome = null;
    this.connects = 0;
    // Start a host when none runs: on open, and after Restart. Once a host
    // answered, its going away shows "host stopped" instead (main.js).
    this.autoStart = true;
  }

  // Start a host when none runs (after Restart, or the old host of a replacement ended).
  // A start already under way is not reset: it stays pending (startPending).
  restart() {
    this.startFailed = false;
    this.autoStart = true;
    this.attempt = 0;
  }

  /** The chat's host terminal (the registry's, as of the last connection attempt), while it runs; null otherwise. */
  hostTerminal() {
    return registeredHost(this.entry);
  }

  /** Whether a host this connection started may still become the chat's (not in the registry or terminals() yet). */
  startPending() {
    const s = this.started;
    if (!s) return false;
    const age = Date.now() - s.at;
    if (age < START_GRACE) return true;
    const runs = !s.address || terminals().some((t) => t.address === s.address && t.state === "live" && runsHost(t));
    return runs && age < START_MAX;
  }

  set(status, error, cx) {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error ?? null;
    this.o.onChange?.(cx);
  }

  start(cx) {
    cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          await this.once(cx);
        } catch (e) {
          this.o.log?.(`connection: ${message(e)}`);
          if (!this.closed) this.set(this.connects ? "reconnecting" : "connecting", message(e), cx);
        }
        this.failPending("disconnected");
        if (this.closed) return;
        await cx.sleep(this.startingUp() ? 100 : BACKOFF[Math.min(this.attempt++, BACKOFF.length - 1)]);
      }
    });
    // Requests nobody answered within their time: fail them, keep the loop.
    this.deadlineTimer = cx.timer.every(1000, () => {
      if (this.closed) return;
      const now = Date.now();
      for (const [id, p] of this.pending) {
        if (now > p.deadline) {
          this.pending.delete(id);
          p.reject(new Error(`${p.op}: no reply from the host`));
        }
      }
    });
  }

  // First open of this chat, waiting for its tab or for the host just started to register: poll
  // fast, the wait is short and the backoff is for a host that is really down.
  startingUp() {
    if (this.connects || this.closed) return false;
    if (this.started) return Date.now() - this.started.at < 4000;
    return !this.o.attachOnly && this.autoStart && !this.startFailed && !this.o.place?.();
  }

  // One connection attempt and, when it works, its whole read loop.
  async once(cx) {
    const entry = await readRegistry(this.o.chat);
    this.entry = entry;
    if (!entry?.port || !entry?.pid) {
      await this.ensureHost(cx, entry);
      return;
    }
    let link;
    try {
      link = await openLink(entry);
    } catch (e) {
      await this.ensureHost(cx, entry);
      return;
    }
    this.link = link;
    try {
      await link.send({ t: "hello", v: 1, token: entry.token, client: "mod" });
      let welcomed = false;
      for (let texts; (texts = await link.next()) !== null; ) {
        const recs = [];
        for (const text of texts) {
          try {
            recs.push(JSON.parse(text));
          } catch {
            this.o.log?.(`bad record: ${text.slice(0, 200)}`);
          }
        }
        for (const rec of recs) {
          if (rec.t === "welcome") {
            welcomed = true;
            this.welcome = rec;
            this.connects++;
            this.attempt = 0;
            this.autoStart = false;
            this.set("connected", null, cx);
          } else if (rec.t === "res") {
            const p = this.pending.get(rec.id);
            if (p) {
              this.pending.delete(rec.id);
              if (rec.ok) p.resolve(rec.data ?? {});
              else p.reject(new NotTaken(rec.error ?? "failed"));
            }
          }
          if (welcomed && rec.t !== "ping") this.o.onRecord(rec, cx); // ping: the host's keepalive
        }
        if (recs.length) this.o.onFlush?.(cx);
      }
      if (!welcomed) {
        // A wrong token (a newer host wrote the registry) closes without a reply.
        this.o.log?.("closed before welcome");
      }
    } finally {
      this.link = null;
      link.close();
      if (!this.closed) this.set("reconnecting", null, cx);
    }
  }

  // No host answered: start one, unless the registry's host still runs (it may
  // be starting, or between clients) or the one we started may not be in yet.
  // Two starts at once can still happen (two windows on one core): the host
  // refuses to be a chat's second (host/claim.ts), so this only saves a process.
  async ensureHost(cx, entry) {
    // A sub-agent's chat only attaches: its host is the parent's to start and end.
    if (this.o.attachOnly) {
      if (this.hostTerminal()) this.set(this.connects ? "reconnecting" : "starting", null, cx);
      else this.set("stopped", "The sub-agent ended", cx);
      return;
    }
    // A start that failed stays failed (its error shown) until Retry (restart).
    if (this.startFailed) return;
    if (this.hostTerminal() || this.startPending()) {
      this.set(this.connects ? "reconnecting" : "starting", null, cx);
      return;
    }
    this.started = null;
    if (!this.autoStart) {
      this.set("stopped", "The chat's host stopped", cx);
      return;
    }
    const place = this.o.place?.();
    if (!place) {
      this.set("connecting", "waiting for the chat's tab", cx);
      return;
    }
    const started = (this.started = { address: null, at: Date.now() });
    this.set("starting", null, cx);
    const cfg = await readConfig();
    // The chat's agent: its props, else what the registry recorded (a reopened chat keeps it).
    const provider = this.o.provider ?? entry?.provider ?? DEFAULT_PROVIDER;
    this.provider = provider;
    const host = cfg.host;
    const agent = cfg.agent(provider);
    if (!host) {
      this.started = null;
      this.startFailed = true;
      this.set("failed", `mods/${MOD}/config.json has no "host"`, cx);
      return;
    }
    const env = { ...agent.env, ...(this.o.hostEnv ?? {}) };
    if (cfg.node) env.HERDR_CHAT_NODE = cfg.node;
    const session = this.o.session ?? entry?.sessionFile ?? null;
    const args = [
      // No --name: the registry and the herdr-chat.chat label identify it, and
      // Herdr's toasts then show the title the host sets (OSC 0). No herdr.*
      // labels yet: the app would adopt it as a visible pane. The chat adds
      // its pane, hidden, to the layout document, then labels it (main.js
      // keepHostHidden). --keep: the core keeps it, as adoption would.
      "run", "--bg", "--json", "--keep", "--no-parent", "--cwd", this.o.cwd,
      "--label", `herdr-chat.chat=${this.o.chat}`, "--label", "herdr-chat.role=host",
      "--", ...hostArgv(cfg, host, Object.entries(env).map(([k, v]) => `${k}=${v}`)), "serve", "--chat", this.o.chat, "--cwd", this.o.cwd, "--state-dir", stateDir(), "--app-home", appHome(), "--provider", provider,
      ...(session ? ["--session", session] : []),
      // A Pi TUI this chat takes over: the host waits for its pid, then uses its model and
      // thinking (only while that pid lives: a later restart of the chat ignores them).
      ...(session && this.o.handOver?.pid ? ["--after-pid", String(this.o.handOver.pid),
        ...(this.o.handOver.model ? ["--model", this.o.handOver.model] : []),
        ...(this.o.handOver.thinking ? ["--thinking", this.o.handOver.thinking] : [])] : []),
      // The agent's command and arguments (readConfig).
      ...(agent.command ? [`--${provider}`, agent.command] : []),
      ...(agent.args.length ? ["--", ...agent.args] : []),
    ];
    const r = await hc(args);
    this.o.log?.(`hc run host: code ${r.code} ${r.stdout.trim()} ${r.stderr.trim()}`);
    if (r.code !== 0) {
      if (this.started === started) this.started = null;
      this.startFailed = true;
      this.set("failed", startError((r.stderr || r.stdout).trim(), this.o.cwd), cx);
      return;
    }
    try {
      started.address = JSON.parse(r.stdout).address ?? null;
    } catch {}
    if (!started.address) started.at = Date.now(); // no address to watch: the grace from now
  }

  req(op, args = {}, { timeout = 30000 } = {}) {
    const link = this.link;
    if (!link || this.status !== "connected") return Promise.reject(new NotTaken("not connected to the host"));
    const id = `m${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, op, deadline: Date.now() + timeout });
      Promise.resolve(link.send({ t: "req", id, op, ...args })).catch((e) => {
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  failPending(why) {
    for (const [, p] of this.pending) p.reject(new Error(why));
    this.pending.clear();
  }

  resync() {
    this.link?.close();
  }

  close() {
    this.closed = true;
    this.deadlineTimer?.cancel();
    this.deadlineTimer = null;
    this.resync();
    this.failPending("connection closed");
  }
}

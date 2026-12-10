import { randomUUID } from "crypto";

const TERMINAL = new Set(["completed", "stopped", "failed"]);
const STATUSES = new Set(["starting", "running", "completed", "stopped", "failed"]);

// ---- Quote Chips ------------------------------------------------------------
//
// A Quote Chip is one explicit piece of context the person attaches in the
// composer: a finalized Primary Agent reply, or a completed Delegation Run's
// result. Delegation Runs never push their output into the Primary Agent on
// their own; only a person clicking Quote / Quote back creates one of these.
// Attached chips travel as structured blocks beside the person's instruction so
// the timeline can stay compact.

export const QUOTE_HEADER = "--- Quote · ";
export const QUOTE_FOOTER = "--- End Quote ---";

export function quoteChipLabel(chip) {
  return `${chip.source} · ${chip.label}`;
}

function quoteText(value) {
  if (typeof value === "string") return value.replace(/\s+$/, "");
  if (value == null) return "";
  return JSON.stringify(value, null, 2);
}

export function normalizeQuoteChip(chip) {
  const source = chip?.source === "Delegation Run" ? "Delegation Run" : "Primary Agent";
  const label = String(chip?.label ?? (source === "Delegation Run" ? "result" : "reply")).trim() || "result";
  return {
    id: String(chip?.id ?? `${source === "Delegation Run" ? "run" : "reply"}:${label}`),
    source,
    label,
    text: quoteText(chip?.text),
  };
}

function replyLabel(text) {
  const first = String(text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (!first) return "reply";
  return `reply · ${first.length > 48 ? `${first.slice(0, 48)}…` : first}`;
}

export function quoteChipFromReply(item) {
  const text = item?.text ?? "";
  return normalizeQuoteChip({
    id: `reply:${item?.id ?? "message"}`,
    source: "Primary Agent",
    label: replyLabel(text),
    text,
  });
}

export function quoteChipFromDelegationRun(run) {
  return normalizeQuoteChip({
    id: `run:${run?.id ?? "delegation"}`,
    source: "Delegation Run",
    label: String(run?.label ?? run?.provider ?? "result"),
    text: quoteText(run?.result) || quoteText(run?.error),
  });
}

// A quoted body may itself contain a delimiter line; escape it so the block
// boundaries stay unambiguous, and restore it when reading the block back.
function escapeQuoteBody(text) {
  return String(text ?? "").replace(/^(--- Quote · .*? ---|--- End Quote ---)$/gm, "\\$1");
}

function unescapeQuoteBody(text) {
  return String(text ?? "").replace(/^\\(--- Quote · .*? ---|--- End Quote ---)$/gm, "$1");
}

export function serializeQuoteChip(chip) {
  return `${QUOTE_HEADER}${chip.source} · ${chip.label} ---\n${escapeQuoteBody(chip.text)}\n${QUOTE_FOOTER}`;
}

export function serializeQuoteChips(chips = []) {
  return chips.map(serializeQuoteChip).join("\n\n");
}

export function composeOutgoingMessage(instruction, chips = []) {
  const body = String(instruction ?? "").replace(/\s+$/, "");
  const context = serializeQuoteChips((chips ?? []).map(normalizeQuoteChip));
  if (!context) return body;
  // The instruction stays first so the host still reads a leading `/skill`
  // command; the quoted context follows as its structured block.
  return body ? `${body}\n\n${context}` : context;
}

export function parseQuotedMessage(text) {
  const source = String(text ?? "");
  const quotes = [];
  const re = /^--- Quote · (.*?) · (.*?) ---\n([\s\S]*?)\n--- End Quote ---$/gm;
  let rest = "";
  let at = 0;
  for (const match of source.matchAll(re)) {
    rest += source.slice(at, match.index);
    at = match.index + match[0].length;
    quotes.push(normalizeQuoteChip({ id: `parsed:${quotes.length}`, source: match[1], label: match[2], text: unescapeQuoteBody(match[3]) }));
  }
  rest += source.slice(at);
  return { quotes, instruction: quotes.length ? rest.trim() : source };
}

function errorText(error) {
  if (typeof error === "string") return error;
  if (error && typeof error.message === "string") return error.message;
  return String(error);
}

function abortError(message) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

export class DelegationController {
  constructor({ installedProviders, startHost, now = Date.now, onChange = () => {} }) {
    this.installedProviders = installedProviders;
    this.startHost = startHost;
    this.now = now;
    this.onChange = onChange;
    this.runs = [];
    this.nextByProvider = new Map();
    this.entries = new Map();
    this.closed = false;
  }

  async providers() {
    return await this.installedProviders();
  }

  async dispatch({ provider, text, images = [] }) {
    if (this.closed) throw new Error("Delegation controller is closed");
    const ordinal = (this.nextByProvider.get(provider) ?? 0) + 1;
    this.nextByProvider.set(provider, ordinal);
    const ts = this.now();
    const id = `c-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const label = `${provider} #${ordinal}`;
    const run = { id, ts, provider, label, text, status: "starting", progress: null, result: null, error: null };
    this.runs.push(run);
    this.onChange(this.runs);
    const ready = deferred();
    const entry = { run, host: null, hostStarted: false, ready, stopRequested: false, stopPromise: null, pendingOps: 1, dispatchPending: true, closed: false };
    this.entries.set(id, entry);

    try {
      const host = await this.startHost({ id, provider, label, onUpdate: (update) => this.#update(entry, update) });
      entry.hostStarted = true;
      entry.host = host;
      ready.resolve();
      if (this.closed) throw new Error("Delegation controller is closed");
      if (entry.stopRequested) {
        await this.stopEntry(entry);
        throw abortError("Delegation stopped before sending");
      }
      await host.send({ text, images });
      this.#settleDispatch(entry);
      if (run.status === "starting") {
        run.status = "running";
        this.onChange(this.runs);
      }
      return run;
    } catch (error) {
      ready.resolve();
      this.#settleDispatch(entry);
      if (entry.stopRequested && !entry.hostStarted) {
        this.#update(entry, { status: "stopped" });
        throw abortError("Delegation stopped while the host was starting");
      }
      this.#update(entry, { status: "failed", error });
      throw error;
    }
  }

  #update(entry, update = {}) {
    const { run } = entry;
    if (TERMINAL.has(run.status)) return;
    let changed = false;
    if (Object.hasOwn(update, "progress")) {
      run.progress = update.progress;
      changed = true;
    }
    if (Object.hasOwn(update, "result")) {
      run.result = update.result;
      changed = true;
    }
    if (Object.hasOwn(update, "error")) {
      run.error = errorText(update.error);
      changed = true;
    }
    const status = STATUSES.has(update.status) ? update.status : Object.hasOwn(update, "error") ? "failed" : null;
    if (status && run.status !== status) {
      run.status = status;
      changed = true;
    }
    if (changed) this.onChange(this.runs);
    this.#maybeClose(entry);
  }

  #settleDispatch(entry) {
    if (!entry.dispatchPending) return;
    entry.dispatchPending = false;
    entry.pendingOps--;
    this.#maybeClose(entry);
  }

  #maybeClose(entry) {
    if (entry.closed || !entry.host) return;
    if (!this.closed && (entry.pendingOps > 0 || !TERMINAL.has(entry.run.status))) return;
    entry.closed = true;
    const host = entry.host;
    entry.host = null;
    host.close();
  }

  async stop(id) {
    const entry = this.entries.get(id);
    if (!entry || TERMINAL.has(entry.run.status)) return false;
    entry.stopRequested = true;
    if (!entry.host) await entry.ready.promise;
    const host = entry.host;
    if (!host) return entry.run.status === "stopped";
    return this.stopEntry(entry);
  }

  stopEntry(entry) {
    if (TERMINAL.has(entry.run.status)) return Promise.resolve(false);
    if (entry.stopPromise) return entry.stopPromise;
    entry.pendingOps++;
    entry.stopPromise = (async () => {
      try {
        await entry.host.stop();
        if (!TERMINAL.has(entry.run.status)) this.#update(entry, { status: "stopped" });
        return true;
      } finally {
        entry.pendingOps--;
        this.#maybeClose(entry);
      }
    })().catch((error) => {
      entry.stopPromise = null;
      throw error;
    });
    return entry.stopPromise;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.entries.values()) this.#maybeClose(entry);
  }
}

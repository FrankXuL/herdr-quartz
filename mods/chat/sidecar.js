// Sidecar persistence for a Chat's delegations (ADR-0001).
//
// `runtime/herdr-chat/host/main.js` is untouched upstream: each provider's own
// session file only stores its own turns. So the client keeps a small manifest
// per (Chat, Primary Agent session file) under `<appHome>/data/herdr-chat/delegations/`
// recording the Delegated Session descriptors and the chronological Delegation
// Run snapshots a restart needs to redraw the timeline.
//
// Pure: no herdr imports, all file access is injected as `io`. `io.write` must
// replace a whole file atomically (a same-directory temp file renamed into
// place); the real adapter in main.js does that. Nothing here throws into the
// Chat: a missing, empty, truncated, corrupt or future-versioned manifest reads
// as an empty state.

export const SIDECAR_VERSION = 1;

const RUN_STATUS = new Set(["starting", "running", "completed", "stopped", "failed"]);
// A run the host was still serving when its sidecar was last written did not
// survive the restart: show it as interrupted, never stuck on "running".
const INTERRUPTED = new Set(["starting", "running"]);
const SESSION_STATUS = new Set(["open", "closed"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const safePart = (value, max) => String(value ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, max);

// One manifest per Chat and primary session file: two primary conversations of
// the same Chat never share a file, and switching back restores each untouched.
export function sidecarFileName(chatId, sessionFile) {
  const chat = safePart(chatId, 80) || "chat";
  const base = safePart(String(sessionFile ?? "").split(/[\\/]/).pop(), 60) || "session";
  return `${chat}.${base}.${fnv1a(String(sessionFile ?? ""))}.json`;
}

function validOrdinal(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function optionalText(value) {
  return typeof value === "string" && value ? value : null;
}

function runStatus(value) {
  const status = RUN_STATUS.has(value) ? value : "stopped";
  return INTERRUPTED.has(status) ? "stopped" : status;
}

function errorText(value) {
  if (typeof value === "string") return value;
  if (value == null) return null;
  try { return JSON.stringify(value); } catch { return String(value); }
}

// A manifest as this (Chat, session file) may use it. Anything malformed is
// dropped, so a hand-edited or half-written file can never break the Chat.
export function normalizeSidecar(raw, { chatId, sessionFile }) {
  const empty = { sessions: [], runs: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  if (raw.version !== SIDECAR_VERSION) return empty;
  if (typeof raw.chatId !== "string" || raw.chatId !== chatId) return empty;
  const saved = optionalText(raw.sessionFile);
  const wanted = optionalText(sessionFile);
  if (saved !== wanted) return empty;

  const sessions = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.sessions) ? raw.sessions : []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const id = typeof entry.id === "string" && ID.test(entry.id) ? entry.id : null;
    const provider = optionalText(entry.provider);
    const ordinal = validOrdinal(entry.ordinal);
    if (!id || !provider || ordinal == null || seen.has(id)) continue;
    seen.add(id);
    sessions.push({
      id,
      provider,
      ordinal,
      label: optionalText(entry.label) ?? `${provider} #${ordinal}`,
      sessionFile: optionalText(entry.sessionFile),
      status: SESSION_STATUS.has(entry.status) ? entry.status : "closed",
      promoted: entry.promoted === true,
    });
  }

  const known = new Set(sessions.map((session) => session.id));
  const runs = [];
  const seenRuns = new Set();
  for (const entry of Array.isArray(raw.runs) ? raw.runs : []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const id = typeof entry.id === "string" && ID.test(entry.id) ? entry.id : null;
    const sessionId = typeof entry.sessionId === "string" && known.has(entry.sessionId) ? entry.sessionId : null;
    const provider = optionalText(entry.provider);
    const ts = typeof entry.ts === "number" && Number.isFinite(entry.ts) && entry.ts >= 0 ? entry.ts : null;
    if (!id || !sessionId || !provider || ts == null || seenRuns.has(id)) continue;
    const session = sessions.find((candidate) => candidate.id === sessionId);
    seenRuns.add(id);
    runs.push({
      id,
      sessionId,
      provider,
      label: optionalText(entry.label) ?? session.label,
      ts,
      anchorItemId: optionalText(entry.anchorItemId),
      text: typeof entry.text === "string" ? entry.text : "",
      status: runStatus(entry.status),
      result: entry.result ?? null,
      error: errorText(entry.error),
      sessionClosed: entry.sessionClosed === true,
    });
  }
  return { sessions, runs };
}

export function serializeSidecar({ chatId, sessionFile, sessions, runs, now }) {
  return JSON.stringify({
    version: SIDECAR_VERSION,
    chatId,
    sessionFile,
    updatedAt: typeof now === "number" ? now : null,
    sessions,
    runs,
  });
}

// The store behind DelegationController. One active scope at a time; writes are
// coalesced onto a single serial chain so an updates burst never interleaves
// two manifests. A save before the Primary Agent has a session file is kept in
// memory (the Chat's current scope) and written once the scope binds.
export class DelegationSidecar {
  constructor({ dir, chatId, io, now = Date.now }) {
    this.dir = dir;
    this.chatId = chatId;
    this.io = io;
    this.now = now;
    this.scope = null;
    this.latest = { sessions: [], runs: [] };
    this.wanted = false;
    this.running = false;
    this.loading = false;
    // Whether this scope ever held a non-empty snapshot. A Chat that never
    // delegated anything must not leave an empty manifest in the data folder.
    this.hasContent = false;
    this.chain = Promise.resolve();
    this.closed = false;
  }

  path() {
    return this.scope ? `${this.dir}/${sidecarFileName(this.chatId, this.scope.sessionFile)}` : null;
  }

  // Bind the current scope and read its manifest. Returns an empty state when
  // nothing was saved yet or the file cannot be trusted.
  //
  // The read happens before the new scope is bound, and `loading` gates #kick,
  // so a save issued (or a write still in flight) while the file is being read
  // can never overwrite the manifest this call is about to restore. Any save
  // buffered during that window belongs to the leaving scope and is dropped.
  async load(sessionFile) {
    const next = optionalText(sessionFile) ? { sessionFile } : null;
    this.loading = true;
    this.wanted = false;
    let state = { sessions: [], runs: [] };
    try {
      if (this.running) await this.chain.catch(() => {});
      if (next) {
        const file = `${this.dir}/${sidecarFileName(this.chatId, next.sessionFile)}`;
        let text = null;
        try { text = await this.io.read(file); } catch { text = null; }
        if (typeof text === "string" && text.trim()) {
          let raw = null;
          try { raw = JSON.parse(text); } catch { raw = null; }
          if (raw) state = normalizeSidecar(raw, { chatId: this.chatId, sessionFile: next.sessionFile });
        }
      }
    } finally {
      this.scope = next;
      this.latest = { sessions: [], runs: [] };
      this.hasContent = state.sessions.length > 0 || state.runs.length > 0;
      this.wanted = false;
      this.loading = false;
    }
    return state;
  }

  detach() {
    this.scope = null;
    this.latest = { sessions: [], runs: [] };
    this.hasContent = false;
  }

  save(snapshot) {
    this.latest = {
      sessions: Array.isArray(snapshot?.sessions) ? snapshot.sessions : [],
      runs: Array.isArray(snapshot?.runs) ? snapshot.runs : [],
    };
    this.wanted = true;
    this.#kick();
  }

  #kick() {
    if (this.running || this.loading || this.closed) return;
    this.running = true;
    this.chain = (async () => {
      try {
        while (this.wanted && !this.closed && !this.loading) {
          this.wanted = false;
          if (!this.scope) continue; // no primary session file yet: buffered
          const empty = this.latest.sessions.length === 0 && this.latest.runs.length === 0;
          // Nothing was ever delegated in this scope: no manifest at all.
          if (empty && !this.hasContent) continue;
          if (!empty) this.hasContent = true;
          const text = serializeSidecar({
            chatId: this.chatId,
            sessionFile: this.scope.sessionFile,
            ...this.latest,
            now: this.now(),
          });
          try { await this.io.write(this.path(), text); } catch { /* keep the Chat usable */ }
        }
      } finally {
        this.running = false;
      }
    })();
  }

  // Wait for the queued writes. Bounded: a continuous updates stream cannot
  // trap a scope switch or a close here.
  async flush() {
    for (let i = 0; i < 100 && !this.closed; i++) {
      if (!this.running && !this.wanted) return;
      if (!this.running) this.#kick();
      await this.chain;
    }
  }

  async close() {
    if (!this.closed) {
      this.wanted = true;
      this.#kick();
      await this.flush();
    }
    this.closed = true;
  }
}

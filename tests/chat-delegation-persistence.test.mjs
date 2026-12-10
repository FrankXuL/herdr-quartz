import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DelegationController, quoteChipFromDelegationRun } from "../mods/chat/delegation.js";
import { buildRows } from "../mods/chat/rows.js";
import { DelegationSidecar, SIDECAR_VERSION, sidecarFileName } from "../mods/chat/sidecar.js";

// Real filesystem: every write is a same-directory temp file renamed into place,
// exactly the atomic primitive the app adapter uses.
function realIo(dir) {
  return {
    read: async (file) => {
      try { return await readFile(file, "utf8"); } catch { return null; }
    },
    write: async (file, text) => {
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

function tempDir(t, prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

// A host that reports exactly what it is asked to: an address, the native
// session file it was launched on, and an update channel back to the controller.
function fakeAdapter() {
  const started = [];
  const channels = new Map();
  const shutdowns = [];
  return {
    started,
    shutdowns,
    channel: (sessionId) => channels.get(sessionId),
    startHost: async ({ id, provider, label, sessionFile, onUpdate }) => {
      started.push({ id, provider, label, sessionFile });
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async () => ({ disposition: "started" }),
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => { shutdowns.push(id); },
      };
    },
  };
}

function controllerWith(adapter, { persist = null, openTab = null, onChange = null } = {}) {
  return new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: adapter.startHost,
    now: () => 1_000,
    persist,
    openTab,
    ...(onChange ? { onChange } : {}),
  });
}

function sidecar(chatId, dir) {
  return new DelegationSidecar({ chatId, dir, io: realIo(dir) });
}

async function run(controller, adapter, payload) {
  const dispatched = await controller.dispatch(payload);
  const session = controller.sessionState(dispatched.sessionId);
  adapter.channel(dispatched.sessionId)({ sessionFile: session?.sessionFile ?? "/native/fallback" }, null);
  return dispatched;
}

async function completed(controller, adapter, payload, result = `${payload.text} done`) {
  const dispatched = await run(controller, adapter, payload);
  adapter.channel(dispatched.sessionId)({ status: "completed", result }, dispatched.id);
  return dispatched;
}

test("a Delegation Run round-trips through the sidecar: descriptors, anchors, result and ordinal", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-roundtrip-");
  const primary = "/native/primary-a.jsonl";

  const first = fakeAdapter();
  const persistA = sidecar("c-roundtrip", dir);
  const chatA = controllerWith(first, { persist: persistA });
  await chatA.setPrimarySession(primary);
  const delegated = await completed(chatA, first, { provider: "codex", text: "Summarize the diff", anchorItemId: "it-7" }, "Line one\nLine two");
  const nativeFile = `/native/delegated-${delegated.sessionId}.jsonl`;
  first.channel(delegated.sessionId)({ sessionFile: nativeFile }, null);
  await persistA.flush();

  const files = await readdir(dir);
  assert.deepEqual(files.filter((name) => name.endsWith(".tmp")), [], "an atomic write leaves no temp file behind");
  assert.deepEqual(files, [sidecarFileName("c-roundtrip", primary)], "one manifest per Chat and primary session file");
  const manifest = JSON.parse(await readFile(path.join(dir, files[0]), "utf8"));
  assert.equal(manifest.version, SIDECAR_VERSION);
  assert.equal(manifest.chatId, "c-roundtrip");
  assert.equal(manifest.sessionFile, primary);
  assert.deepEqual(manifest.sessions.map(({ provider, ordinal, label, sessionFile, status, promoted }) => (
    { provider, ordinal, label, sessionFile, status, promoted })), [{
    provider: "codex", ordinal: 1, label: "codex #1", sessionFile: nativeFile, status: "open", promoted: false,
  }]);
  assert.deepEqual(manifest.runs.map(({ anchorItemId, status, result }) => ({ anchorItemId, status, result })), [
    { anchorItemId: "it-7", status: "completed", result: "Line one\nLine two" },
  ]);

  // The parent Chat actually closes and finishes writing before the next view
  // opens: the session hibernates (host stopped) but is not ended by the person.
  await chatA.close();
  assert.deepEqual(first.shutdowns, [delegated.sessionId], "closing the parent Chat stops the warm host");

  // A fresh view (a reopened Chat, a restarted Herdr) reads the same manifest.
  const second = fakeAdapter();
  const persistB = sidecar("c-roundtrip", dir);
  const chatB = controllerWith(second, { persist: persistB });
  await chatB.setPrimarySession(primary);

  assert.deepEqual(second.started, [], "restoration never launches a background host");
  assert.equal(chatB.runs.length, 1);
  const restored = chatB.runs[0];
  assert.equal(restored.id, delegated.id);
  assert.equal(restored.status, "completed");
  assert.equal(restored.anchorItemId, "it-7");
  assert.equal(restored.result, "Line one\nLine two");
  assert.equal(restored.sessionClosed, false, "a parent Chat close never marks the session's runs closed");
  assert.ok(chatB.openSessions().some(({ id }) => id === restored.sessionId),
    "a hibernated session is still an @ target after the reopen");
  const state = chatB.sessionState(restored.sessionId);
  assert.equal(state.status, "open", "hibernation is not the person's Close: the session stays open");
  assert.equal(state.sessionFile, nativeFile);
  assert.equal(state.terminal, null, "a restored Delegation Session starts cold");
  assert.equal(state.promoted, false);
  assert.equal(state.resumable, true);

  const next = await run(chatB, second, { provider: "codex", text: "Second task" });
  assert.equal(next.label, "codex #2", "restored ordinals continue, so a new session cannot reuse codex #1");
  await persistB.close();
  await persistA.close();
  await chatB.close();
  await chatA.close();
});

test("the sidecar treats a missing, empty, corrupt or future-versioned manifest as an empty state", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-corrupt-");
  const primary = "/native/primary-b.jsonl";
  const file = path.join(dir, sidecarFileName("c-corrupt", primary));
  await mkdir(dir, { recursive: true });

  const cases = [
    ["missing", null],
    ["empty", ""],
    ["truncated", "{\"version\":1,\"sessions\":[{"],
    ["not json", "definitely not json"],
    ["future version", JSON.stringify({ version: SIDECAR_VERSION + 1, chatId: "c-corrupt", sessionFile: primary, sessions: [], runs: [] })],
    ["foreign chat", JSON.stringify({ version: SIDECAR_VERSION, chatId: "c-other", sessionFile: primary, sessions: [], runs: [] })],
    ["foreign session", JSON.stringify({ version: SIDECAR_VERSION, chatId: "c-corrupt", sessionFile: "/native/other.jsonl", sessions: [], runs: [] })],
    ["bad fields", JSON.stringify({
      version: SIDECAR_VERSION, chatId: "c-corrupt", sessionFile: primary,
      sessions: [{ id: "s-bad id", provider: "codex", ordinal: 1 }, { id: "s-ok", provider: "codex", ordinal: "1" }, null],
      runs: [{ id: "c-x", sessionId: "missing", provider: "codex", ts: 1, text: "" }, { id: "c-y", sessionId: "s-ok", provider: "codex" }, 5],
    })],
  ];

  for (const [name, text] of cases) {
    if (text != null) await writeFile(file, text);
    const adapter = fakeAdapter();
    const controller = controllerWith(adapter, { persist: sidecar("c-corrupt", dir) });
    await controller.setPrimarySession(primary);
    assert.deepEqual(controller.runs, [], `${name} reads as no runs`);
    assert.deepEqual(controller.openSessions(), [], `${name} reads as no sessions`);
    await controller.close();
    assert.deepEqual(adapter.started, [], `${name} never launches a host`);
  }
});

test("an interrupted run is shown as stopped, never stuck on running, and still quotes back", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-interrupted-");
  const primary = "/native/primary-c.jsonl";
  const file = path.join(dir, sidecarFileName("c-interrupted", primary));
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify({
    version: SIDECAR_VERSION, chatId: "c-interrupted", sessionFile: primary,
    sessions: [{ id: "s-live", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: "/native/d1.jsonl", status: "open", promoted: false }],
    runs: [
      { id: "c-run", sessionId: "s-live", provider: "codex", label: "codex #1", ts: 5, text: "Was running", status: "running", result: null },
      { id: "c-done", sessionId: "s-live", provider: "codex", label: "codex #1", ts: 6, text: "Finished", status: "completed", result: "the saved answer" },
    ],
  }));

  const adapter = fakeAdapter();
  const controller = controllerWith(adapter, { persist: sidecar("c-interrupted", dir) });
  await controller.setPrimarySession(primary);

  assert.deepEqual(controller.runs.map(({ status }) => status), ["stopped", "completed"]);
  assert.deepEqual(adapter.started, []);

  const quote = quoteChipFromDelegationRun(controller.runs[1]);
  assert.equal(quote.source, "Delegation Run");
  assert.equal(quote.text, "the saved answer", "Quote back works straight from the persisted snapshot");
  await controller.close();
});

test("timeline restoration respects each run's anchor, and falls back to time without one", async () => {
  const items = [
    { id: "u1", kind: "user", ts: 100, text: "first" },
    { id: "a1", kind: "assistant", ts: 200, text: "reply" },
    { id: "u2", kind: "user", ts: 300, text: "second" },
    { id: "a2", kind: "assistant", ts: 400, text: "reply two" },
  ];
  const runs = [
    { id: "r1", ts: 250, sessionId: "s1", provider: "codex", label: "codex #1", text: "anchored one", status: "completed", anchorItemId: "a1" },
    { id: "r2", ts: 150, sessionId: "s1", provider: "codex", label: "codex #1", text: "anchored two", status: "completed", anchorItemId: "a1" },
    { id: "r3", ts: 350, sessionId: "s1", provider: "codex", label: "codex #1", text: "by time", status: "completed", anchorItemId: null },
  ];
  const rows = buildRows(items, { phase: "idle", dialog: null }, runs);
  assert.deepEqual(rows.map((r) => r.id), ["u1", "a1", "r1", "r2", "u2", "r3", "a2"],
    "anchored runs sit right behind their Primary Agent item, in dispatch order");

  const fallback = buildRows(items, { phase: "idle", dialog: null }, [
    { ...runs[0], anchorItemId: "it-gone" },
    runs[2],
  ]);
  assert.deepEqual(fallback.map((r) => r.id), ["u1", "a1", "r1", "u2", "r3", "a2"],
    "an anchor the current items lost falls back to the timestamp order");
});

test("a restored cold session lazily relaunches on its saved native session file", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-lazy-");
  const primary = "/native/primary-d.jsonl";

  const first = fakeAdapter();
  const persistA = sidecar("c-lazy", dir);
  const chatA = controllerWith(first, { persist: persistA });
  await chatA.setPrimarySession(primary);
  const dispatched = await completed(chatA, first, { provider: "codex", text: "Build the index" });
  const nativeFile = `/native/delegated-${dispatched.sessionId}.jsonl`;
  first.channel(dispatched.sessionId)({ sessionFile: nativeFile }, null);
  await persistA.flush();

  const second = fakeAdapter();
  const opened = [];
  const persistB = sidecar("c-lazy", dir);
  const chatB = controllerWith(second, { persist: persistB, openTab: async (target) => opened.push(target) });
  await chatB.setPrimarySession(primary);
  assert.deepEqual(second.started, []);

  // `@agent` continuation: the cold session's host starts attached to its file.
  const followUp = await run(chatB, second, { sessionId: dispatched.sessionId, text: "Continue" });
  assert.equal(followUp.sessionId, dispatched.sessionId);
  assert.deepEqual(second.started.map(({ id, sessionFile }) => ({ id, sessionFile })), [
    { id: dispatched.sessionId, sessionFile: nativeFile },
  ], "a continuation relaunches the host on --session <saved file>");

  // Peek on a warm session reuses that host.
  second.started.length = 0;
  const peek = await chatB.peek(dispatched.sessionId);
  assert.equal(peek.terminal, `t-${dispatched.sessionId}`);
  assert.deepEqual(second.started, [], "Peek reuses the warm host");

  // ↗ Tab: still warm, so promotion attaches the tab to it without another start.
  const promoted = await chatB.promote(dispatched.sessionId);
  assert.equal(promoted.ok, true);
  assert.equal(promoted.terminal, peek.terminal);
  assert.deepEqual(opened.map(({ chat }) => chat), [dispatched.sessionId]);
  assert.deepEqual(second.started, []);
  assert.equal(chatB.sessionState(dispatched.sessionId).promoted, true);
  await persistB.close();
  await persistA.close();
  await chatB.close();
  await chatA.close();
});

test("a direct cold Peek starts exactly one host on the saved native session file", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-cold-peek-");
  const primary = "/native/primary-p.jsonl";
  const seed = fakeAdapter();
  const persistA = sidecar("c-cold-peek", dir);
  const chatA = controllerWith(seed, { persist: persistA });
  await chatA.setPrimarySession(primary);
  const dispatched = await completed(chatA, seed, { provider: "codex", text: "Index the tree" });
  const nativeFile = `/native/delegated-${dispatched.sessionId}.jsonl`;
  seed.channel(dispatched.sessionId)({ sessionFile: nativeFile }, null);
  await persistA.flush();
  await chatA.close();

  const adapter = fakeAdapter();
  const notifications = [];
  const persistB = sidecar("c-cold-peek", dir);
  const chatB = controllerWith(adapter, { persist: persistB, onChange: () => notifications.push(Date.now()) });
  await chatB.setPrimarySession(primary);
  assert.deepEqual(adapter.started, [], "restoration is cold");

  // No dispatch first: Peek is the very first thing the person clicks.
  const peeked = await chatB.peek(dispatched.sessionId);
  assert.deepEqual(adapter.started.map(({ id, sessionFile }) => ({ id, sessionFile })), [
    { id: dispatched.sessionId, sessionFile: nativeFile },
  ], "cold Peek relaunches the session exactly once on --session <saved file>");
  assert.equal(peeked.terminal, `t-${dispatched.sessionId}`);
  assert.ok(notifications.length >= 1, "a cold relaunch notifies the card of its new terminal");

  await chatB.peek(dispatched.sessionId);
  assert.equal(adapter.started.length, 1, "a second Peek reuses that host");
  await persistB.close();
  await chatB.close();
  await persistA.close();
  await chatA.close();
});

test("a direct cold ↗ Tab starts one host, opens the tab and persists promoted", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-cold-tab-");
  const primary = "/native/primary-t.jsonl";
  const seed = fakeAdapter();
  const persistA = sidecar("c-cold-tab", dir);
  const chatA = controllerWith(seed, { persist: persistA });
  await chatA.setPrimarySession(primary);
  const dispatched = await completed(chatA, seed, { provider: "codex", text: "Open me" });
  const nativeFile = `/native/delegated-${dispatched.sessionId}.jsonl`;
  seed.channel(dispatched.sessionId)({ sessionFile: nativeFile }, null);
  await persistA.flush();
  await chatA.close();

  const adapter = fakeAdapter();
  const opened = [];
  const persistB = sidecar("c-cold-tab", dir);
  const chatB = controllerWith(adapter, { persist: persistB, openTab: async (target) => opened.push(target) });
  await chatB.setPrimarySession(primary);
  assert.deepEqual(adapter.started, []);

  const promoted = await chatB.promote(dispatched.sessionId);
  assert.equal(promoted.ok, true);
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [nativeFile],
    "cold ↗ Tab relaunches the session exactly once on its saved file");
  assert.deepEqual(opened.map(({ chat }) => chat), [dispatched.sessionId]);
  assert.equal(chatB.sessionState(dispatched.sessionId).promoted, true);
  await persistB.flush();

  const persistC = sidecar("c-cold-tab", dir);
  const reloaded = controllerWith(fakeAdapter(), { persist: persistC });
  await reloaded.setPrimarySession(primary);
  assert.equal(reloaded.sessionState(dispatched.sessionId).promoted, true, "the promoted flag reached the sidecar");
  await persistC.close();
  await reloaded.close();
  await persistB.close();
  await chatB.close();
  await persistA.close();
  await chatA.close();
});

test("a /resume round-trip keeps an unpromoted warm session open and resumable", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-resume-");
  const primaryA = "/native/primary-ra.jsonl";
  const primaryB = "/native/primary-rb.jsonl";
  const adapter = fakeAdapter();
  const persist = sidecar("c-resume", dir);
  const controller = controllerWith(adapter, { persist });
  assert.equal(await controller.setPrimarySession(primaryA), true, "the first bind reports a switch");
  const dispatched = await run(controller, adapter, { provider: "codex", text: "Warm in A" });
  adapter.channel(dispatched.sessionId)({ sessionFile: "/native/d-ra.jsonl" }, null);
  assert.equal(dispatched.status, "running", "the run is in flight when the primary session switches");

  assert.equal(await controller.setPrimarySession(primaryA), false, "an unchanged session file switches nothing");
  assert.equal(await controller.setPrimarySession(primaryB), true);
  assert.deepEqual(adapter.shutdowns, [dispatched.sessionId], "leaving A stops its warm host");
  assert.deepEqual(controller.runs, [], "B starts with no A cards");
  assert.deepEqual(controller.openSessions(), [], "and no A @ targets");

  assert.equal(await controller.setPrimarySession(primaryA), true, "switching back restores A");
  const restored = controller.sessionState(dispatched.sessionId);
  assert.equal(restored.status, "open", "the /resume round-trip never closed the session");
  assert.equal(restored.resumable, true);
  const restoredRun = controller.runs.find(({ id }) => id === dispatched.id);
  assert.equal(restoredRun.status, "stopped", "an in-flight run is settled, not left stuck on running");
  assert.equal(restoredRun.sessionClosed, false);
  assert.ok(controller.openSessions().some(({ id }) => id === dispatched.sessionId));

  // Still directly usable: Peek relaunches the same saved conversation once,
  // and a continuation then reuses that host.
  adapter.started.length = 0;
  const peeked = await controller.peek(dispatched.sessionId);
  assert.equal(peeked.terminal, `t-${dispatched.sessionId}`);
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), ["/native/d-ra.jsonl"]);
  const followUp = await run(controller, adapter, { sessionId: dispatched.sessionId, text: "Continue in A" });
  assert.equal(followUp.sessionId, dispatched.sessionId);
  assert.equal(adapter.started.length, 1, "the continuation reuses the host Peek relaunched");

  await persist.close();
  await controller.close();
});

test("a delegated Chat that never dispatched writes no manifest", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-empty-");
  const persist = sidecar("c-empty", dir);
  const controller = controllerWith(fakeAdapter(), { persist });
  await controller.setPrimarySession("/native/primary-empty.jsonl");
  await controller.close();
  const files = await readdir(dir).catch(() => []);
  assert.deepEqual(files, [], "an unused Chat leaves no empty JSON behind");
  await persist.close();
});

test("a save issued while the sidecar is reading cannot overwrite the manifest being restored", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-race-");
  const chatId = "c-race";
  const primary = "/native/primary-race.jsonl";
  const file = path.join(dir, sidecarFileName(chatId, primary));
  await mkdir(dir, { recursive: true });
  const manifest = {
    version: SIDECAR_VERSION, chatId, sessionFile: primary,
    sessions: [{ id: "s-race", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: "/native/d-race.jsonl", status: "open", promoted: false }],
    runs: [{ id: "c-race", sessionId: "s-race", provider: "codex", label: "codex #1", ts: 10, text: "Saved", status: "completed", result: "saved answer" }],
  };
  const original = JSON.stringify(manifest);
  await writeFile(file, original);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const writes = [];
  const io = {
    read: async (path) => { await gate; return readFile(path, "utf8"); },
    write: async (path, text) => {
      writes.push(text);
      const tmp = `${path}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, path);
    },
  };
  const persist = new DelegationSidecar({ dir, chatId, io });
  const loading = persist.load(primary);
  // A mutation from the leaving view lands mid-read.
  persist.save({ sessions: [], runs: [] });
  release();

  const state = await loading;
  await persist.flush();
  assert.equal(state.sessions.length, 1);
  assert.equal(state.runs.length, 1);
  assert.equal(await readFile(file, "utf8"), original, "the manifest the load read is untouched");
  assert.deepEqual(writes, [], "no write from the load window reached disk");
  await persist.close();
});

test("a restored session with no saved session file stays out of @ and refuses continuation", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-guard-");
  const primary = "/native/primary-e.jsonl";
  const file = path.join(dir, sidecarFileName("c-guard", primary));
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify({
    version: SIDECAR_VERSION, chatId: "c-guard", sessionFile: primary,
    sessions: [{ id: "s-nofile", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: null, status: "open", promoted: false }],
    runs: [{ id: "c-his", sessionId: "s-nofile", provider: "codex", label: "codex #1", ts: 10, text: "Old", status: "completed", result: "old answer" }],
  }));

  const adapter = fakeAdapter();
  const opened = [];
  const persist = sidecar("c-guard", dir);
  const controller = controllerWith(adapter, { persist, openTab: async (target) => opened.push(target) });
  await controller.setPrimarySession(primary);

  assert.deepEqual(controller.sessionState("s-nofile").resumable, false);
  assert.deepEqual(controller.openSessions(), [], "an unrestorable cold session is not an @ target");
  await assert.rejects(
    controller.dispatch({ sessionId: "s-nofile", text: "Continue", images: [] }),
    /no saved conversation to resume yet/,
    "a continuation cannot silently start an empty conversation",
  );
  assert.deepEqual(adapter.started, [], "the rejected continuation starts nothing");
  const peek = await controller.peek("s-nofile");
  assert.deepEqual({ terminal: peek.terminal, reason: peek.reason }, { terminal: null, reason: "unresumable" });
  const promoted = await controller.promote("s-nofile");
  assert.deepEqual(promoted, { ok: false, reason: "unresumable" });
  assert.deepEqual(adapter.started, [], "neither action launches a fresh host without a saved conversation");
  assert.deepEqual(opened, []);
  await controller.close();
});

test("/new and /resume scope isolation: no card, no @ target, no ordinal leaks across primary sessions", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-scope-");
  const primaryA = "/native/primary-a.jsonl";
  const primaryB = "/native/primary-b.jsonl";

  const adapter = fakeAdapter();
  const opened = [];
  const persist = sidecar("c-scope", dir);
  const controller = controllerWith(adapter, { persist, openTab: async (target) => opened.push(target) });
  await controller.setPrimarySession(primaryA);
  const inA = await completed(controller, adapter, { provider: "codex", text: "Only in A" }, "A answer");
  adapter.channel(inA.sessionId)({ sessionFile: "/native/d-a.jsonl" }, null);

  // A promoted session is an independent tab: leaving the scope must never end it.
  const promoted = await controller.promote(inA.sessionId);
  assert.equal(promoted.ok, true);
  const shutdownsBefore = adapter.shutdowns.length;

  await controller.setPrimarySession(primaryB);
  assert.deepEqual(controller.runs, [], "the arriving primary session owns no A cards");
  assert.deepEqual(controller.openSessions().map(({ id }) => id), [], "and no A @ targets");
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [null],
    "only the original A dispatch started a host; the scope switch did not");
  assert.equal(adapter.shutdowns.length, shutdownsBefore, "the promoted tab's host stays warm");

  const inB = await completed(controller, adapter, { provider: "codex", text: "Only in B" }, "B answer");
  assert.equal(inB.label, "codex #1", "B numbers its own sessions");
  assert.deepEqual(controller.runs.map(({ id }) => id), [inB.id], "B shows only its own card");

  await controller.setPrimarySession(primaryA);
  assert.deepEqual(controller.runs.map(({ id, result }) => ({ id, result })), [{ id: inA.id, result: "A answer" }],
    "switching back restores A's timeline, not B's");
  assert.equal(controller.sessionState(inA.sessionId).promoted, true, "the promoted flag survives the round-trip");

  // `/new` before the host names its file: the timeline clears, and binding the
  // new file restores only what that scope saved.
  await controller.setPrimarySession(null);
  assert.deepEqual(controller.runs, []);
  await controller.setPrimarySession(primaryB);
  assert.deepEqual(controller.runs.map(({ id }) => id), [inB.id]);
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [null, null],
    "still zero hosts launched by any scope switch");
  await controller.close();
});

test("the arriving scope does not shut down warm sessions it never owned", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-retire-");
  const adapter = fakeAdapter();
  const persist = sidecar("c-retire", dir);
  const controller = controllerWith(adapter, { persist });
  await controller.setPrimarySession("/native/primary-a.jsonl");
  await run(controller, adapter, { provider: "claude", text: "Warm A" });

  assert.deepEqual(adapter.shutdowns, []);
  await controller.setPrimarySession("/native/primary-b.jsonl");
  assert.equal(adapter.shutdowns.length, 1, "leaving a scope ends its warm, unpromoted session");
  assert.deepEqual(controller.openSessions(), []);
  await controller.close();
});

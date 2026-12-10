import assert from "node:assert/strict";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";

test("providers lists the installed providers", async () => {
  const controller = new DelegationController({
    installedProviders: async () => ["claude", "codex"],
  });

  assert.deepEqual(await controller.providers(), ["claude", "codex"]);
});

test("dispatch creates numbered Delegation Runs and sends only their prompts and images", async () => {
  const started = [];
  const sent = [];
  let time = 100;
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    now: () => time++,
    startHost: async (session) => {
      started.push(session);
      return {
        send: async (payload) => sent.push(payload),
        stop: async () => {},
        close() {},
      };
    },
  });

  const first = await controller.dispatch({
    provider: "codex",
    text: "Review this patch",
    images: ["/tmp/patch.png"],
  });
  const second = await controller.dispatch({ provider: "codex", text: "Check the edge case", images: [] });
  const third = await controller.dispatch({ provider: "claude", text: "Explain the API", images: [] });

  assert.deepEqual([first.label, second.label, third.label], ["codex #1", "codex #2", "claude #1"]);
  assert.deepEqual([first.ts, second.ts, third.ts], [100, 101, 102]);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(sent.map(({ text, images, mode }) => ({ text, images, mode })), [
    { text: "Review this patch", images: ["/tmp/patch.png"], mode: "auto" },
    { text: "Check the edge case", images: [], mode: "auto" },
    { text: "Explain the API", images: [], mode: "auto" },
  ]);
  assert.deepEqual(started.map(({ provider, label }) => ({ provider, label })), [
    { provider: "codex", label: "codex #1" },
    { provider: "codex", label: "codex #2" },
    { provider: "claude", label: "claude #1" },
  ]);
  assert.deepEqual([first.sessionId, second.sessionId, third.sessionId], started.map(({ id }) => id),
    "each new Delegated Session gets its own warm host, and each Delegation Run names it");
  assert.deepEqual(controller.runs, [first, second, third]);
  assert.deepEqual(controller.runs.map(({ status }) => status), ["running", "running", "running"]);
});

test("Delegation Runs start independently and dispatch resolves after each prompt is accepted", async () => {
  const gates = { codex: deferred(), claude: deferred() };
  const acknowledgements = { codex: deferred(), claude: deferred() };
  const sendStarted = { codex: deferred(), claude: deferred() };
  const updates = {};
  const started = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: ({ provider, onUpdate }) => {
      started.push(provider);
      updates[provider] = onUpdate;
      return gates[provider].promise;
    },
  });

  const codexDispatch = controller.dispatch({ provider: "codex", text: "First", images: [] });
  const claudeDispatch = controller.dispatch({ provider: "claude", text: "Second", images: [] });
  assert.deepEqual(started, ["codex", "claude"]);
  assert.deepEqual(controller.runs.map(({ status }) => status), ["starting", "starting"]);

  gates.claude.resolve({
    send: () => { sendStarted.claude.resolve(); return acknowledgements.claude.promise; },
    stop: async () => {}, close() {},
  });
  await sendStarted.claude.promise;
  const claudeRun = controller.runs[1];
  assert.equal(claudeRun.status, "starting", "the Delegation Run stays starting until send is accepted");
  acknowledgements.claude.resolve();
  assert.strictEqual(await claudeDispatch, claudeRun);
  assert.equal(claudeRun.status, "running");
  assert.equal(controller.runs[0].status, "starting", "the other Delegation Run can still be starting");
  updates.claude({ status: "completed", result: "Second task done" });
  assert.equal(claudeRun.status, "completed", "turn completion arrives after dispatch resolves");

  gates.codex.resolve({
    send: () => { sendStarted.codex.resolve(); return acknowledgements.codex.promise; },
    stop: async () => {}, close() {},
  });
  await sendStarted.codex.promise;
  acknowledgements.codex.resolve();
  const codexRun = await codexDispatch;
  assert.equal(codexRun.status, "running");
  updates.codex({ status: "completed", result: "First task done" });
  assert.equal(codexRun.status, "completed", "dispatch acceptance and turn completion are separate events");
});

test("progress and final results update a Delegation Run, and terminal states ignore late events", async () => {
  let update;
  const changes = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { send: async () => {}, stop: async () => {}, close() {} };
    },
    onChange: (runs) => changes.push(runs.map(({ status }) => status)),
  });

  const run = await controller.dispatch({ provider: "codex", text: "Inspect", images: [] });
  update({ progress: { text: "Searching", tool: "rg" } });
  assert.deepEqual(run.progress, { text: "Searching", tool: "rg" });
  update({ status: "completed", progress: "Done", result: "Found the issue" });
  update({ status: "failed", error: "late error", result: "wrong result" });

  assert.equal(run.status, "completed");
  assert.equal(run.progress, "Done");
  assert.equal(run.result, "Found the issue");
  assert.equal(run.error, null);
  assert.deepEqual(changes, [["starting"], ["running"], ["running"], ["completed"]]);
});

test("an error update without an explicit status fails the Delegation Run", async () => {
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { send: async () => {}, stop: async () => {}, close() {} };
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Run", images: [] });
  update({ error: "The child session ended" });
  update({ progress: "late update" });

  assert.equal(run.status, "failed");
  assert.equal(run.error, "The child session ended");
  assert.equal(run.progress, null);
});

test("stop aborts only its Delegation Run and preserves its terminal status against late updates", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: async ({ id, onUpdate }) => {
      const host = {
        id,
        onUpdate,
        stopped: 0,
        async send() {},
        async stop() { this.stopped++; },
        close() {},
      };
      hosts.push(host);
      return host;
    },
  });

  const first = await controller.dispatch({ provider: "codex", text: "Keep working", images: [] });
  const second = await controller.dispatch({ provider: "claude", text: "Stop this one", images: [] });
  await controller.stop(second.id);

  assert.equal(first.status, "running");
  assert.equal(second.status, "stopped");
  assert.deepEqual(hosts.map(({ stopped }) => stopped), [0, 1]);
  hosts[1].onUpdate({ status: "completed", result: "late completion" });
  await controller.stop(second.id);
  assert.equal(second.status, "stopped");
  assert.equal(hosts[1].stopped, 1, "stopping an already stopped run is idempotent");
});

test("stopping while a host starts marks the Delegation Run stopped before sending", async () => {
  const start = deferred();
  let sends = 0;
  let stops = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise.then(() => ({
      async send() { sends++; },
      async stop() { stops++; },
      close() {},
    })),
  });

  const outcome = controller.dispatch({ provider: "codex", text: "Do not send", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const run = controller.runs[0];
  const stopping = controller.stop(run.id);
  start.resolve();

  assert.equal(await stopping, true);
  const finished = await outcome;
  assert.equal(finished.error.name, "AbortError");
  assert.equal(run.status, "stopped");
  assert.deepEqual({ sends, stops }, { sends: 0, stops: 1 });
});

test("a rejected host start or send rejects dispatch and records a failed Delegation Run", async () => {
  const startFailure = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw new Error("host unavailable"); },
  });
  await assert.rejects(startFailure.dispatch({ provider: "codex", text: "Try", images: [] }), /host unavailable/);
  assert.equal(startFailure.runs[0].status, "failed");
  assert.equal(startFailure.runs[0].error, "host unavailable");

  let failedLinkCloses = 0;
  const sendFailure = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => ({
      async send() { throw new Error("prompt rejected"); },
      async stop() {},
      close() { failedLinkCloses++; },
    }),
  });
  await assert.rejects(sendFailure.dispatch({ provider: "codex", text: "Retry", images: [] }), /prompt rejected/);
  assert.equal(sendFailure.runs[0].status, "failed");
  assert.equal(sendFailure.runs[0].error, "prompt rejected");
  assert.equal(failedLinkCloses, 0, "a rejected send keeps the warm Delegated Session for a retry");
});

test("close disconnects active Delegation Run clients without stopping their warm hosts", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => {
      const host = { closed: 0, stopped: 0, async send() { return { disposition: "pending" }; }, async stop() { this.stopped++; }, close() { this.closed++; } };
      hosts.push(host);
      return host;
    },
  });
  const first = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  const second = await controller.dispatch({ provider: "codex", text: "Two", images: [] });

  controller.close();
  controller.close();
  assert.deepEqual(hosts.map(({ closed, stopped }) => ({ closed, stopped })), [
    { closed: 1, stopped: 0 },
    { closed: 1, stopped: 0 },
  ]);
  assert.deepEqual([first.status, second.status], ["running", "running"]);
});

test("a completed Delegation Run keeps its warm session client until the Chat closes", async () => {
  const acknowledgement = deferred();
  const sendStarted = deferred();
  let update;
  let closed = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        send: () => { sendStarted.resolve(); return acknowledgement.promise; },
        async stop() {},
        close() { closed++; },
      };
    },
  });

  const dispatch = controller.dispatch({ provider: "codex", text: "Finish quickly", images: [] });
  await sendStarted.promise;
  update({ status: "completed", result: "Done" });
  assert.equal(closed, 0, "the event channel stays open while send acknowledgement is pending");
  acknowledgement.resolve();
  const run = await dispatch;

  assert.equal(run.status, "completed");
  assert.equal(closed, 0, "a finished run no longer tears the warm session down");
  await controller.close();
  assert.equal(closed, 1, "closing the parent Chat releases the warm client once");
  await controller.close();
  assert.equal(closed, 1, "disposing twice does not close the client twice");
});

test("controller close disconnects a Delegation Run client waiting for send acceptance and rejects future Delegation Runs", async () => {
  const acknowledgement = deferred();
  const sendStarted = deferred();
  let closed = 0;
  let starts = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => {
      starts++;
      return {
        send: () => { sendStarted.resolve(); return acknowledgement.promise; },
        async stop() {},
        close() {
          closed++;
          acknowledgement.reject(new Error("client closed"));
        },
      };
    },
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Waiting for acceptance", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  await sendStarted.promise;

  controller.close();
  assert.equal(closed, 1, "closing the view disconnects a client even if acceptance never arrives");
  await assert.rejects(controller.dispatch({ provider: "codex", text: "After close", images: [] }), /closed/);
  assert.equal(starts, 1);
  const finished = await outcome;
  assert.equal(finished.error.message, "client closed");
  assert.equal(controller.runs[0].status, "failed");
});

test("controller close during startup closes the arriving Delegation Run client without sending", async () => {
  const start = deferred();
  let sends = 0;
  let closed = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise,
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Do not send", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));

  controller.close();
  start.resolve({
    async send() { sends++; },
    async stop() {},
    close() { closed++; },
  });

  const finished = await outcome;
  assert.match(finished.error.message, /closed/);
  assert.equal(controller.runs[0].status, "stopped", "a Chat close during startup is a stop, not a failed task");
  assert.deepEqual({ sends, closed }, { sends: 0, closed: 1 });
});

test("stopping during host startup records stopped and rejects with AbortError if startup fails", async () => {
  const start = deferred();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise,
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Cancel while starting", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const run = controller.runs[0];
  const stopping = controller.stop(run.id);
  start.reject(new Error("host startup interrupted"));

  const stopped = await stopping;
  const finished = await outcome;
  assert.equal(stopped, true);
  assert.equal(finished.error.name, "AbortError");
  assert.equal(run.status, "stopped");
  assert.equal(run.error, null, "a user cancellation during startup is not shown as a failed Delegation Run");
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function warmHost() {
  const host = {
    sent: [], starts: 0, stops: 0, shuts: 0, closes: 0,
    async send(payload) { host.sent.push(payload); },
    async stop() { host.stops++; },
    async shutdown() { host.shuts++; },
    close() { host.closes++; },
  };
  return host;
}

test("openSessions and targets list only this Chat's unclosed Delegated Sessions", async () => {
  const started = [];
  const controller = new DelegationController({
    installedProviders: async () => ["claude", "codex"],
    startHost: async (session) => { started.push(session); return warmHost(); },
  });

  const first = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  await controller.dispatch({ provider: "claude", text: "Two", images: [] });
  await controller.dispatch({ provider: "codex", text: "Three", images: [] });

  assert.deepEqual(controller.openSessions().map(({ provider, label }) => ({ provider, label })), [
    { provider: "claude", label: "claude #1" },
    { provider: "codex", label: "codex #1" },
    { provider: "codex", label: "codex #2" },
  ], "existing Delegated Sessions are ordered by provider then number");

  const targets = await controller.targets();
  assert.deepEqual(targets.map((target) => target.kind === "session" ? `session:${target.label}` : `provider:${target.provider}`), [
    "session:claude #1", "session:codex #1", "session:codex #2", "provider:claude", "provider:codex",
  ], "the @ menu lists existing Delegated Sessions alongside new providers");

  await controller.closeSession(first.sessionId);
  assert.deepEqual(controller.openSessions().map(({ label }) => label), ["claude #1", "codex #2"],
    "a closed Delegated Session leaves the @ target list");
  assert.equal(started.length, 3);
});

test("two Chat-scoped controllers never see each other's Delegated Sessions", async () => {
  const make = () => new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => warmHost(),
  });
  const chatA = make();
  const chatB = make();

  const a = await chatA.dispatch({ provider: "codex", text: "A only", images: [] });
  const b = await chatB.dispatch({ provider: "codex", text: "B only", images: [] });

  assert.notEqual(a.sessionId, b.sessionId, "the same provider number in two Chats is two different Delegated Sessions");
  assert.deepEqual(chatA.openSessions().map(({ id }) => id), [a.sessionId]);
  assert.deepEqual(chatB.openSessions().map(({ id }) => id), [b.sessionId]);
  const bTargets = await chatB.targets();
  assert.equal(bTargets.some((target) => target.kind === "session" && target.id === a.sessionId), false,
    "another tab's Delegated Session can never be addressed from this Chat");
});

test("dispatching to an existing Delegated Session reuses its warm host and appends a new card", async () => {
  const hosts = [];
  let time = 10;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => time++,
    startHost: async () => { const host = warmHost(); hosts.push(host); return host; },
  });

  const first = await controller.dispatch({ provider: "codex", text: "Plan the work", images: [] });
  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Now do it", images: [], mode: "auto" });

  assert.equal(hosts.length, 1, "the second run reuses the warm Delegated Session host");
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.label, first.label, "the new card bears the same Delegated Session label");
  assert.deepEqual(controller.runs.map(({ sessionId, label }) => ({ sessionId, label })), [
    { sessionId: first.sessionId, label: "codex #1" },
    { sessionId: first.sessionId, label: "codex #1" },
  ], "both Delegation Runs stay in the parent timeline under one session");
  assert.equal(second.ts > first.ts, true, "the new card is appended later in time");

  const third = await controller.dispatch({ provider: "codex", text: "A separate task", images: [] });
  assert.equal(hosts.length, 2, "a new provider target still starts its own Delegated Session");
  assert.equal(third.label, "codex #2");
  assert.notEqual(third.sessionId, first.sessionId);
});

test("dispatching to a running Delegated Session carries Enter steer and Alt+Enter followUp modes", async () => {
  const sent = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => ({
      async send(payload) { sent.push(payload); },
      async stop() {}, async shutdown() {}, close() {},
    }),
  });

  const first = await controller.dispatch({ provider: "codex", text: "First", images: [] });
  await controller.dispatch({ sessionId: first.sessionId, text: "Steer this", images: [], mode: "auto" });
  await controller.dispatch({ sessionId: first.sessionId, text: "Follow up", images: [], mode: "followUp" });

  assert.deepEqual(sent.map(({ text, mode }) => ({ text, mode })), [
    { text: "First", mode: "auto" },
    { text: "Steer this", mode: "auto" },
    { text: "Follow up", mode: "followUp" },
  ], "queue semantics are forwarded to the host unchanged");
});

test("an explicit Close shuts the warm host down but keeps completed snapshots in the timeline", async () => {
  const hosts = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      const host = warmHost();
      hosts.push(host);
      return host;
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Review the diff", images: [] });
  update({ status: "completed", result: "Reviewed" });
  assert.equal(run.status, "completed");

  assert.equal(await controller.closeSession(run.sessionId), true);
  assert.equal(hosts[0].shuts, 1, "Close gracefully shuts the background host down");
  assert.equal(controller.openSessions().length, 0, "the closed session leaves the @ list");
  assert.deepEqual(controller.runs.map(({ id, status, result, sessionClosed }) => ({ id, status, result, sessionClosed })), [
    { id: run.id, status: "completed", result: "Reviewed", sessionClosed: true },
  ], "the completed Delegation Run snapshot stays in the parent timeline");

  await assert.rejects(controller.dispatch({ sessionId: run.sessionId, text: "Again", images: [] }), /closed/);
  assert.equal(await controller.closeSession(run.sessionId), false, "closing twice is a no-op");
  assert.equal(hosts[0].shuts, 1);
});

test("closing the parent Chat gracefully stops every non-promoted Delegated Session host", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: async () => { const host = warmHost(); hosts.push(host); return host; },
  });
  const codex = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  await controller.dispatch({ provider: "claude", text: "Two", images: [] });
  await controller.dispatch({ provider: "codex", text: "Three", images: [] });
  controller.markPromoted(codex.sessionId); // #5 detaches a promoted session

  await controller.close();
  assert.deepEqual(hosts.map(({ shuts }) => shuts), [0, 1, 1],
    "a promoted Delegated Session survives the parent Chat close; the rest shut down once");
  await controller.close();
  assert.deepEqual(hosts.map(({ shuts }) => shuts), [0, 1, 1], "closing the Chat is idempotent");
});

test("closing the parent Chat while a session starts shuts the arriving host down without sending", async () => {
  const start = deferred();
  const hosts = [];
  let sends = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise.then(() => {
      const host = warmHost();
      host.send = async () => { sends++; };
      hosts.push(host);
      return host;
    }),
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Do not send", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const closing = controller.close();
  start.resolve();
  await closing;

  const finished = await outcome;
  assert.equal(finished.error.name, "AbortError");
  assert.deepEqual({ sends, shuts: hosts.map(({ shuts }) => shuts) }, { sends: 0, shuts: [1] },
    "a host that arrived after the Chat closed is shut down, never sent to");
  assert.equal(controller.runs[0].sessionClosed, false,
    "a parent Chat close hibernates the session instead of ending it");
  assert.equal(controller.sessionState(controller.runs[0].sessionId).status, "open");
});

test("concurrent follow-ups to one starting Delegated Session share a single host start", async () => {
  const start = deferred();
  let starts = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => {
      starts++;
      return start.promise.then(() => warmHost());
    },
  });
  const first = controller.dispatch({ provider: "codex", text: "First", images: [] });
  const second = controller.dispatch({ sessionId: controller.runs[0].sessionId, text: "Second", images: [], mode: "followUp" });
  start.resolve();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(starts, 1, "one Delegated Session starts one warm host even under concurrent dispatch");
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(controller.runs.length, 2);
});


test("a new Delegated Session whose host never starts leaves the @ target list", async () => {
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw new Error("host unavailable"); },
  });

  await assert.rejects(controller.dispatch({ provider: "codex", text: "Try", images: [] }), /host unavailable/);
  assert.deepEqual(controller.openSessions(), [], "a session that never got a host is not a ghost target");
  const targets = await controller.targets();
  assert.equal(targets.some((target) => target.kind === "session"), false);
  assert.equal(controller.runs[0].status, "failed");
  assert.equal(controller.runs[0].sessionClosed, true, "its failed Delegation Run snapshot is marked closed");
});

test("stopping a brand-new session before it sends also retires its ghost session", async () => {
  const start = deferred();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise,
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Cancel me", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const run = controller.runs[0];
  await controller.stop(run.id);
  start.reject(new Error("host startup interrupted"));
  const finished = await outcome;

  assert.equal(finished.error.name, "AbortError");
  assert.equal(run.status, "stopped");
  assert.deepEqual(controller.openSessions(), [], "a stopped-before-send session never started, so it is not addressable");
});

test("installed providers are cached across targets and retried after a failure", async () => {
  let calls = 0;
  let fail = true;
  const controller = new DelegationController({
    installedProviders: async () => {
      calls++;
      if (fail) throw new Error("registry warming");
      return ["codex"];
    },
    startHost: async () => warmHost(),
  });

  await assert.rejects(controller.targets(), /registry warming/);
  assert.equal(calls, 1, "a failed provider lookup is not cached");
  fail = false;
  assert.deepEqual((await controller.targets()).map((target) => target.provider), ["codex"]);
  await controller.targets();
  assert.equal(calls, 2, "a successful provider lookup is reused across @ menu updates");
});

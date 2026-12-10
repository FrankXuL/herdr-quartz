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
  assert.deepEqual(sent, [
    { text: "Review this patch", images: ["/tmp/patch.png"] },
    { text: "Check the edge case", images: [] },
    { text: "Explain the API", images: [] },
  ]);
  assert.deepEqual(started.map(({ id, provider, label }) => ({ id, provider, label })), [
    { id: first.id, provider: "codex", label: "codex #1" },
    { id: second.id, provider: "codex", label: "codex #2" },
    { id: third.id, provider: "claude", label: "claude #1" },
  ]);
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
  assert.equal(failedLinkCloses, 1, "a rejected send releases its client link");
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

test("terminal updates for a Delegation Run release the client only after send acceptance settles", async () => {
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
  assert.equal(closed, 1, "a completed run releases its client link once");
  controller.close();
  assert.equal(closed, 1, "disposing after completion does not close the client twice");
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
  assert.equal(controller.runs[0].status, "failed");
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

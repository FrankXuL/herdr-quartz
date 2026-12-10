import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");

function classFrom(sourceText, marker, expression, context) {
  const start = sourceText.indexOf(marker);
  const end = sourceText.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, `the host bundle should contain ${marker}`);
  return vm.runInNewContext(`${sourceText.slice(start, end + 3)}\n${expression};`, context);
}

const str = (value) => typeof value === "string" ? value : undefined;
const intervals = [];
const CodexMapper = classFrom(source, "var CodexMapper = class {", "CodexMapper", {
  TEXT_ITEMS: new Set(["agentMessage", "reasoning", "plan"]),
  NON_TOOLS: new Set(["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction", "hookPrompt", "enteredReviewMode", "exitedReviewMode", "subAgentActivity"]),
  str4: str,
  num4: (value) => typeof value === "number" && Number.isFinite(value) ? value : undefined,
  userContent: () => ({ text: "", images: 0, imageBlocks: [] }),
  toolArgs: (item) => ({ tool: item.tool, prompt: item.prompt, receiverThreadIds: item.receiverThreadIds ?? [] }),
  toolResult: (item) => ({ output: "", images: [], isError: item.status === "failed", declined: item.status === "declined" }),
  planStatus: (status) => status === "completed" ? "completed" : status === "inProgress" ? "in_progress" : "pending",
  usageOf3: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null }),
  addUsage2: (a, b) => a ?? b,
});
const CodexAdapter = classFrom(source, "var CodexAdapter = class {", "CodexAdapter", {
  CODEX_TOOLS: {},
  CODEX_PERMISSION_MODES: [],
  presetOf: () => null,
  policyLabel: () => "",
  CodexMapper,
  readImageFile: () => null,
  str6: str,
  setInterval: (callback, delay) => {
    const interval = { callback, delay, active: true, unref() {} };
    intervals.push(interval);
    return interval;
  },
  clearInterval: (interval) => { interval.active = false; },
});

function adapterHarness() {
  const events = [];
  const adapter = new CodexAdapter({ command: "codex", args: [], cwd: "/repo" });
  adapter.thread = "root-thread";
  adapter.mapper.reset(adapter.thread);
  adapter.host = { emit: (event) => events.push(event), log() {}, running: true, working: true };
  return { adapter, events };
}

test("a spawn item start registers receiver threads before child notifications arrive", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");

  mapper.notification("item/started", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "collabAgentToolCall",
      id: "spawn-call-1",
      tool: "spawnAgent",
      status: "inProgress",
      senderThreadId: "root-thread",
      receiverThreadIds: ["child-thread-1"],
      agentsStates: {},
    },
  });

  assert.equal(mapper.isChild("child-thread-1"), true);
  assert.equal(mapper.parentOf("child-thread-1"), "spawn-call-1");

  const events = mapper.notification("item/started", {
    threadId: "child-thread-1",
    turnId: "child-turn-1",
    item: { type: "agentMessage", id: "child-message-1", text: "", phase: null },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    { type: "assistant_start", parent: "spawn-call-1" },
  ]);
});

test("a single-recipient agent action is nested under the receiver's spawn card", () => {
  const { adapter, events } = adapterHarness();
  adapter.onNotification("item/started", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });

  adapter.onNotification("item/started", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "send-call-1", tool: "sendInput", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], prompt: "Check the failing test.", agentsStates: {},
    },
  });

  const action = events.find((event) => event.callId === "send-call-1");
  assert.equal(action?.parent, "spawn-call-1");
  assert.equal(action?.args?.prompt, "Check the failing test.");
});

test("a multi-agent wait reports semantic status without creating a top-level agent card", () => {
  const { adapter, events } = adapterHarness();
  for (const [spawnId, childId] of [["spawn-1", "child-1"], ["spawn-2", "child-2"]]) adapter.onNotification("item/started", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: spawnId, tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: [childId], agentsStates: {},
    },
  });
  adapter.onNotification("item/started", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "wait-call-1", tool: "wait", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1", "child-thread-2"], agentsStates: {},
    },
  });

  assert.equal(events.some((event) => event.type === "tool_started" && event.callId === "wait-call-1"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter((event) => event.type === "status").at(-1))), {
    type: "status", key: "codex-collab:wait-call-1", text: "Waiting for 2 agents",
  });
});

test("completed collab actions apply terminal agent states and clear a status after targets narrow", () => {
  for (const tool of ["wait", "sendInput", "closeAgent"]) {
    const { adapter, events } = adapterHarness();
    adapter.proc = { exited: false, request: async () => ({ data: [] }) };
    for (const [spawnId, childId] of [["spawn-1", "child-1"], ["spawn-2", "child-2"]]) {
      const spawn = {
        type: "collabAgentToolCall", id: spawnId, tool: "spawnAgent", status: "inProgress",
        senderThreadId: "root-thread", receiverThreadIds: [childId], agentsStates: {},
      };
      adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: spawn });
      adapter.onNotification("item/completed", { threadId: "root-thread", turnId: "root-turn", item: { ...spawn, status: "completed" } });
    }
    const action = {
      type: "collabAgentToolCall", id: `${tool}-call`, tool, status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-1", "child-2"], agentsStates: {},
    };
    adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: action });
    const startStatus = events.find((event) => event.type === "status" && event.key === `codex-collab:${action.id}` && event.text);
    assert.ok(startStatus, `${tool} should expose its multi-target operation status`);

    adapter.onNotification("item/completed", {
      threadId: "root-thread", turnId: "root-turn",
      item: {
        ...action,
        status: "completed",
        receiverThreadIds: ["child-1"],
        agentsStates: {
          "child-1": { status: "completed", message: "first agent finished" },
          "child-2": { status: "errored", message: "second agent failed" },
        },
      },
    });

    const clearIndex = events.findIndex((event) => event.type === "status" && event.key === `codex-collab:${action.id}` && event.text === null);
    const actionEndIndex = events.findIndex((event) => event.type === "tool_ended" && event.callId === action.id);
    const firstSpawnEndIndex = events.findIndex((event) => event.type === "tool_ended" && event.callId === "spawn-1");
    const secondSpawn = events.find((event) => event.type === "tool_ended" && event.callId === "spawn-2");
    assert.ok(clearIndex >= 0, `${tool} completion should clear its prior status`);
    assert.ok(actionEndIndex >= 0, `${tool} action should keep its call id`);
    assert.ok(firstSpawnEndIndex > clearIndex, "the operation status should clear before its spawn card settles");
    assert.equal(events[actionEndIndex].parent, "spawn-1");
    assert.equal(secondSpawn?.isError, true);
    assert.equal(secondSpawn?.result?.agentsStates?.["child-2"]?.status, "errored");
    assert.equal(secondSpawn?.result?.agentsStates?.["child-2"]?.message, "second agent failed");
    assert.equal(adapter.mapper.spawnCalls.size, 0);
  }
});

test("mapper item applies aggregate states without an adapter notification", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");
  for (const [spawnId, childId] of [["spawn-1", "child-1"], ["spawn-2", "child-2"]]) {
    const spawn = {
      type: "collabAgentToolCall", id: spawnId, tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: [childId], agentsStates: {},
    };
    mapper.item("root-thread", "started", spawn);
    mapper.item("root-thread", "completed", { ...spawn, status: "completed" });
  }
  const action = {
    type: "collabAgentToolCall", id: "direct-wait", tool: "wait", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-1", "child-2"], agentsStates: {},
  };
  const started = mapper.item("root-thread", "started", action);
  const completed = mapper.item("root-thread", "completed", {
    ...action,
    status: "completed",
    receiverThreadIds: ["child-1"],
    agentsStates: {
      "child-1": { status: "completed", message: "first done" },
      "child-2": { status: "errored", message: "second failed" },
    },
  });

  assert.ok(started.some((event) => event.type === "status" && event.key === "codex-collab:direct-wait" && event.text));
  assert.ok(completed.some((event) => event.type === "status" && event.key === "codex-collab:direct-wait" && event.text === null));
  const spawnEnd = completed.find((event) => event.type === "tool_ended" && event.callId === "spawn-2");
  assert.equal(spawnEnd?.isError, true);
  assert.equal(spawnEnd?.result?.agentsStates?.["child-2"]?.status, "errored");
  assert.equal(spawnEnd?.result?.agentsStates?.["child-2"]?.message, "second failed");
});

test("a root turn end settles a spawn even when its completed item was never observed", async () => {
  const outcomes = [
    ["failed", "errored"],
    ["interrupted", "interrupted"],
    ["completed", "shutdown"],
  ];
  for (const [turnStatus, childStatus] of outcomes) {
    const { adapter, events } = adapterHarness();
    adapter.proc = { exited: false, request: async () => ({ data: [] }), async stop() {} };
    for (const [spawnId, childId] of [["spawn-1", "child-1"], ["spawn-2", "child-2"]]) {
      adapter.onNotification("item/started", {
        threadId: "root-thread", turnId: "root-turn",
        item: {
          type: "collabAgentToolCall", id: spawnId, tool: "spawnAgent", status: "inProgress",
          senderThreadId: "root-thread", receiverThreadIds: [childId], agentsStates: {},
        },
      });
    }
    const wait = {
      type: "collabAgentToolCall", id: "wait-before-root-end", tool: "wait", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-1", "child-2"], agentsStates: {},
    };
    adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: wait });
    const singleAction = {
      type: "collabAgentToolCall", id: "single-before-root-end", tool: "sendInput", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-1"], prompt: "Continue", agentsStates: {},
    };
    adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: singleAction });
    const timer = intervals.at(-1);

    adapter.onNotification("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-turn", status: turnStatus, ...(turnStatus === "failed" ? { error: { message: "root turn failed" } } : {}) },
    });

    assert.equal(timer.active, false);
    assert.equal(adapter.childPulls.size, 0);
    assert.ok(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-before-root-end" && event.text === null));
    assert.equal(events.some((event) => event.type === "tool_ended" && event.callId === wait.id), false, "an unfinished multi-target wait stays a semantic status, not a top-level card");
    const singleEnded = events.find((event) => event.type === "tool_ended" && event.callId === singleAction.id);
    assert.equal(singleEnded?.parent, "spawn-1", "single-target work stays under its spawn card");
    for (const [spawnId, childId] of [["spawn-1", "child-1"], ["spawn-2", "child-2"]]) {
      const ended = events.find((event) => event.type === "tool_ended" && event.callId === spawnId);
      assert.ok(ended, `${spawnId} should settle when the root turn ends`);
      if (spawnId === "spawn-1") assert.ok(events.indexOf(singleEnded) < events.indexOf(ended), "nested work ends before its spawn card");
      assert.equal(ended.isError, true, "an unobserved child must not be reported as successful");
      assert.equal(ended.result?.agentsStates?.[childId]?.status, childStatus);
      if (turnStatus === "failed") assert.equal(ended.result?.agentsStates?.[childId]?.message, "root turn failed");
    }
    assert.equal(adapter.mapper.spawnCalls.size, 0);
    await adapter.dispose();
  }
});

test("a compaction turn end also settles child work after stopping polling", async () => {
  const { adapter, events } = adapterHarness();
  adapter.proc = { exited: false, request: async () => ({ data: [] }), async stop() {} };
  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-1"], agentsStates: {},
    },
  });
  const wait = {
    type: "collabAgentToolCall", id: "wait-before-compact", tool: "wait", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-1", "unknown-child"], agentsStates: {},
  };
  adapter.mapper.childParents.set("unknown-child", "other-spawn");
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: wait });
  let resolved = false;
  adapter.compacting = { turn: "root-turn", resolve() { resolved = true; }, reject() {}, ended: true };

  adapter.onNotification("turn/completed", { threadId: "root-thread", turn: { id: "root-turn", status: "completed" } });

  assert.equal(resolved, true);
  assert.ok(events.some((event) => event.type === "tool_ended" && event.callId === "spawn-1" && event.isError));
  assert.ok(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-before-compact" && event.text === null));
  assert.equal(adapter.mapper.spawnCalls.size, 0);
  await adapter.dispose();
});

test("a main turn settles nested spawn cards from the deepest child upward", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");
  const rootSpawn = {
    type: "collabAgentToolCall", id: "root-spawn", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-1"], agentsStates: {},
  };
  mapper.item("root-thread", "started", rootSpawn);
  mapper.item("root-thread", "completed", { ...rootSpawn, status: "completed" });
  mapper.item("child-1", "started", {
    type: "collabAgentToolCall", id: "nested-spawn", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "child-1", receiverThreadIds: ["grandchild-1"], agentsStates: {},
  });

  const events = mapper.turnCompleted("root-thread", { id: "root-turn", status: "completed" });
  const nestedEnd = events.find((event) => event.type === "tool_ended" && event.callId === "nested-spawn");
  const rootEnd = events.find((event) => event.type === "tool_ended" && event.callId === "root-spawn");

  assert.equal(nestedEnd?.isError, true);
  assert.equal(nestedEnd?.result?.agentsStates?.["grandchild-1"]?.status, "shutdown");
  assert.equal(rootEnd?.isError, true);
  assert.equal(rootEnd?.result?.agentsStates?.["child-1"]?.status, "shutdown");
  assert.ok(events.indexOf(nestedEnd) < events.indexOf(rootEnd));
  assert.equal(mapper.spawnCalls.size, 0);
});

test("main turn cleanup includes nested spawns after their parent card already settled", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");
  const rootSpawn = {
    type: "collabAgentToolCall", id: "settled-root-spawn", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-1"], agentsStates: {},
  };
  mapper.item("root-thread", "started", rootSpawn);
  mapper.item("root-thread", "completed", {
    ...rootSpawn,
    status: "completed",
    agentsStates: { "child-1": { status: "completed", message: "child returned" } },
  });
  assert.equal(mapper.spawnCalls.has(rootSpawn.id), false);
  mapper.item("child-1", "started", {
    type: "collabAgentToolCall", id: "orphaned-nested-spawn", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "child-1", receiverThreadIds: ["grandchild-1"], agentsStates: {},
  });

  const events = mapper.turnCompleted("root-thread", { id: "root-turn", status: "completed" });
  const nestedEnd = events.find((event) => event.type === "tool_ended" && event.callId === "orphaned-nested-spawn");

  assert.equal(nestedEnd?.isError, true);
  assert.equal(nestedEnd?.result?.agentsStates?.["grandchild-1"]?.status, "shutdown");
  assert.equal(mapper.spawnCalls.size, 0);
});

test("one completed wait leaves parallel status alone, while reset and thread replacement clear active keys", () => {
  const { adapter, events } = adapterHarness();
  adapter.proc = { exited: false, request: async () => ({ data: [] }) };
  const children = ["child-1", "child-2", "child-3", "child-4"];
  children.forEach((childId, index) => adapter.mapper.childParents.set(childId, `spawn-${index + 1}`));
  const waitA = {
    type: "collabAgentToolCall", id: "wait-a", tool: "wait", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-1", "child-2"], agentsStates: {},
  };
  const waitB = { ...waitA, id: "wait-b", receiverThreadIds: ["child-3", "child-4"] };
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "turn-1", item: waitA });
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "turn-1", item: waitB });
  adapter.onNotification("item/completed", {
    threadId: "root-thread", turnId: "turn-1",
    item: { ...waitA, status: "completed", receiverThreadIds: ["child-1"] },
  });

  assert.ok(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-a" && event.text === null));
  assert.equal(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-b" && event.text === null), false);
  assert.ok(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-b" && event.text === "Waiting for 2 agents"));

  adapter.resetRun();
  assert.ok(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-b" && event.text === null));

  const waitAfterReset = { ...waitB, id: "wait-after-reset" };
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "turn-2", item: waitAfterReset });
  adapter.applyThread({ thread: { id: "next-root-thread" }, modelProvider: "openai" }, false);
  assert.ok(events.some((event) => event.type === "status" && event.key === "codex-collab:wait-after-reset" && event.text === null));
});

test("a completed spawn call stays running until its child turn completes", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");
  const spawn = {
    type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
  };
  mapper.notification("item/started", { threadId: "root-thread", turnId: "root-turn", item: spawn });
  const spawnCompleted = mapper.notification("item/completed", {
    threadId: "root-thread", turnId: "root-turn", item: { ...spawn, status: "completed" },
  });
  assert.equal(spawnCompleted.some((event) => event.type === "tool_ended" && event.callId === spawn.id), false);

  const childCompleted = mapper.turnCompleted("child-thread-1", { id: "child-turn-1", status: "completed" });
  assert.equal(childCompleted.some((event) => event.type === "tool_ended" && event.callId === spawn.id && event.isError === false), true);
});

test("a failed or declined spawn without receivers preserves its result and closes", () => {
  for (const status of ["failed", "declined"]) {
    const mapper = new CodexMapper();
    mapper.reset("root-thread");
    const spawn = {
      type: "collabAgentToolCall", id: `spawn-${status}`, tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: [], agentsStates: {},
    };
    mapper.notification("item/started", { threadId: "root-thread", turnId: "root-turn", item: spawn });
    const ended = mapper.notification("item/completed", {
      threadId: "root-thread", turnId: "root-turn", item: { ...spawn, status },
    }).find((event) => event.type === "tool_ended");

    assert.equal(ended?.callId, spawn.id);
    assert.equal(ended?.isError, status === "failed");
    assert.equal(ended?.declined ?? false, status === "declined");
    assert.equal(mapper.spawnCalls.has(spawn.id), false);
    assert.equal(mapper.openToolIds.includes(spawn.id), false);
  }
});

test("a terminal spawn aggregate settles through the child result path", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");
  const spawn = {
    type: "collabAgentToolCall", id: "spawn-call-terminal", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: [], agentsStates: {},
  };
  mapper.notification("item/started", { threadId: "root-thread", turnId: "root-turn", item: spawn });
  const events = mapper.notification("item/completed", {
    threadId: "root-thread", turnId: "root-turn",
    item: { ...spawn, status: "completed", agentsStates: { "child-thread-1": { status: "errored", message: "worker failed" } } },
  });
  const ended = events.find((event) => event.type === "tool_ended" && event.callId === spawn.id);

  assert.equal(ended?.isError, true);
  assert.equal(ended?.result?.agentsStates?.["child-thread-1"]?.status, "errored");
  assert.equal(ended?.result?.agentsStates?.["child-thread-1"]?.message, "worker failed");
  assert.equal(mapper.spawnCalls.has(spawn.id), false);
});

test("child item push and pulled snapshots share one lifecycle and do not duplicate overlapping text", () => {
  const mapper = new CodexMapper();
  mapper.reset("root-thread");
  mapper.notification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });
  mapper.notification("item/started", {
    threadId: "child-thread-1", turnId: "child-turn-1",
    item: { type: "agentMessage", id: "child-message-1", text: "", phase: null },
  });

  const pulledPartial = mapper.observeChildItem("child-thread-1", {
    type: "agentMessage", id: "child-message-1", text: "Hel", phase: null,
  }, false);
  const overlappingPush = mapper.notification("item/agentMessage/delta", {
    threadId: "child-thread-1", turnId: "child-turn-1", itemId: "child-message-1", delta: "Hel",
  });
  const nextPush = mapper.notification("item/agentMessage/delta", {
    threadId: "child-thread-1", turnId: "child-turn-1", itemId: "child-message-1", delta: "lo",
  });
  const completedPull = mapper.observeChildItem("child-thread-1", {
    type: "agentMessage", id: "child-message-1", text: "Hello", phase: null,
  }, true);
  const overlappingCompletion = mapper.notification("item/completed", {
    threadId: "child-thread-1", turnId: "child-turn-1",
    item: { type: "agentMessage", id: "child-message-1", text: "Hello", phase: null },
  });

  const deltas = [...pulledPartial, ...overlappingPush, ...nextPush, ...completedPull]
    .filter((event) => event.type === "assistant_delta")
    .map((event) => event.delta);
  assert.deepEqual(deltas, ["Hel", "lo"]);
  assert.equal(completedPull.find((event) => event.type === "assistant_block_end")?.text, "Hello");
  assert.deepEqual(JSON.parse(JSON.stringify(overlappingCompletion)), []);
});

test("a silent child poll uses one full turn snapshot and observes items without status", async () => {
  const { adapter, events } = adapterHarness();
  const requests = [];
  adapter.proc = {
    exited: false,
    async request(method, params) {
      requests.push({ method, params });
      assert.equal(method, "thread/turns/list");
      return { data: [{
        id: "child-turn-1",
        status: "inProgress",
        items: [
          { type: "userMessage", id: "child-user-1", content: [] },
          { type: "agentMessage", id: "child-message-1", text: "Working on the task", phase: null },
          { type: "commandExecution", id: "child-tool-1", status: "inProgress", command: "echo work", aggregatedOutput: "working" },
        ],
      }] };
    },
    async stop() {},
  };

  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });

  const timer = intervals.at(-1);
  const state = adapter.childPulls.get("child-thread-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(timer?.delay, 1000);
  assert.deepEqual(requests.map((request) => request.method), ["thread/turns/list"]);
  assert.equal(requests[0]?.params?.threadId, "child-thread-1");
  assert.equal(requests[0]?.params?.limit, 1);
  assert.equal(requests[0]?.params?.itemsView, "full");
  assert.equal(events.some((event) => event.type === "assistant_delta" && event.delta === "Working on the task" && event.parent === "spawn-call-1"), true);
  assert.equal(events.some((event) => event.type === "tool_started" && event.callId === "child-tool-1" && event.parent === "spawn-call-1"), true);
  adapter.stopChildPolling();
});

test("a terminal full snapshot observes every item beyond 25 and updates the spawn aggregate", async () => {
  const { adapter, events } = adapterHarness();
  const tail = { type: "agentMessage", id: "tail-message", text: "the final child step", phase: null };
  const items = [
    { type: "userMessage", id: "child-user-1", content: [] },
    { type: "agentMessage", id: "child-message-1", text: "Started without status", phase: null },
    { type: "commandExecution", id: "child-tool-1", status: "completed", command: "echo work", aggregatedOutput: "done" },
    ...Array.from({ length: 27 }, (_, index) => ({ type: "reasoning", id: `reason-${index}`, summary: [`step ${index}`] })),
    tail,
  ];
  const requests = [];
  adapter.proc = {
    exited: false,
    async request(method, params) {
      requests.push({ method, params });
      return { data: [{ id: "child-turn-1", status: "completed", items }] };
    },
    async stop() {},
  };
  const spawn = {
    type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
  };
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: spawn });
  adapter.onNotification("item/completed", { threadId: "root-thread", turnId: "root-turn", item: { ...spawn, status: "completed" } });
  const state = adapter.childPulls.get("child-thread-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(requests.length, 1);
  assert.equal(events.some((event) => event.type === "assistant_block_end" && event.text === tail.text && event.parent === "spawn-call-1"), true);
  const result = events.find((event) => event.type === "tool_ended" && event.callId === "spawn-call-1");
  assert.equal(result?.result?.agentsStates?.["child-thread-1"]?.status, "completed");
  assert.equal(adapter.childPulls.has("child-thread-1"), false);
  await adapter.dispose();
});

test("child pushes suppress polling and silent polling is globally capped", async () => {
  const { adapter } = adapterHarness();
  const pending = [];
  const requestedThreads = [];
  let active = 0;
  let peak = 0;
  adapter.proc = {
    exited: false,
    request(method, params) {
      assert.equal(method, "thread/turns/list");
      requestedThreads.push(params.threadId);
      active++;
      peak = Math.max(peak, active);
      return new Promise((resolve) => pending.push(() => {
        active--;
        resolve({ data: [] });
      }));
    },
    async stop() {},
  };
  for (let index = 0; index < 25; index++) {
    adapter.onNotification("item/started", {
      threadId: "root-thread", turnId: "root-turn",
      item: {
        type: "collabAgentToolCall", id: `spawn-${index}`, tool: "spawnAgent", status: "inProgress",
        senderThreadId: "root-thread", receiverThreadIds: [`child-${index}`], agentsStates: {},
      },
    });
  }
  adapter.onNotification("item/started", {
    threadId: "child-0", turnId: "child-turn-0",
    item: { type: "agentMessage", id: "child-push-0", text: "live update", phase: null },
  });

  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 2);
  assert.equal(requestedThreads.includes("child-0"), false);
  assert.equal(peak, 2);
  assert.equal(adapter.childPullBusy, 2);

  pending[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 3);
  assert.equal(peak, 2);

  adapter.stopChildPolling();
  for (const finish of pending.slice(1)) finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(adapter.childPulls.size, 0);
  assert.equal(adapter.childPullBusy, 0);
});

test("a failed child turn settles the spawn card and immediately stops its poll", () => {
  const { adapter, events } = adapterHarness();
  adapter.proc = { exited: false, request: async () => ({ data: [] }) };
  const spawn = {
    type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
    senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
  };
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: spawn });
  adapter.onNotification("item/completed", { threadId: "root-thread", turnId: "root-turn", item: { ...spawn, status: "completed" } });
  const timer = intervals.at(-1);

  adapter.onNotification("turn/completed", {
    threadId: "child-thread-1",
    turn: { id: "child-turn-1", status: "failed", error: { message: "review agent failed" } },
  });

  assert.equal(timer.active, false);
  assert.equal(events.some((event) => event.type === "tool_ended" && event.callId === spawn.id && event.isError === true), true);
  assert.equal(events.some((event) => event.type === "assistant_end" && event.stopReason === "error" && event.parent === spawn.id), true);
});

test("main turn end cancels an in-flight child pull without stale events", async () => {
  const { adapter, events } = adapterHarness();
  let resolveTurns;
  let requests = 0;
  adapter.proc = {
    exited: false,
    request(method) {
      requests++;
      assert.equal(method, "thread/turns/list");
      return new Promise((resolve) => { resolveTurns = resolve; });
    },
    async stop() {},
  };
  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });
  const timer = intervals.at(-1);
  const state = adapter.childPulls.get("child-thread-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 1);

  adapter.onNotification("turn/completed", { threadId: "root-thread", turn: { id: "root-turn", status: "completed" } });
  const eventCountAfterEnd = events.length;
  assert.equal(timer.active, false);
  resolveTurns({ data: [{ id: "child-turn-1", status: "completed", items: [{ type: "agentMessage", id: "late-child-message", text: "stale", phase: null }] }] });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(requests, 1);
  assert.equal(events.length, eventCountAfterEnd);
  await adapter.dispose();
});

test("kill stops active child polling before late responses arrive", async () => {
  const { adapter, events } = adapterHarness();
  let resolveTurns;
  let killed = false;
  let stopped = false;
  let requests = 0;
  adapter.proc = {
    exited: false,
    request(method) {
      assert.equal(method, "thread/turns/list");
      requests++;
      return new Promise((resolve) => { resolveTurns = resolve; });
    },
    killNow() { killed = true; },
    async stop() { stopped = true; },
  };
  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });
  const timer = intervals.at(-1);
  const state = adapter.childPulls.get("child-thread-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 1);

  adapter.kill();
  assert.equal(killed, true);
  assert.equal(adapter.childPulls.size, 0);
  assert.equal(timer.active, false);
  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-after-kill", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-after-kill"], agentsStates: {},
    },
  });
  assert.equal(adapter.childPulls.size, 0);
  const eventCountAfterKill = events.length;
  resolveTurns({ data: [{ id: "child-turn-1", status: "completed", items: [{ type: "agentMessage", id: "late-child-message", text: "stale", phase: null }] }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(events.length, eventCountAfterKill);

  await adapter.dispose();
  assert.equal(stopped, true);
});

test("dispose stops an in-flight child poll and ignores its late response", async () => {
  const { adapter, events } = adapterHarness();
  let resolveTurns;
  adapter.proc = {
    exited: false,
    request(method) {
      assert.equal(method, "thread/turns/list");
      return new Promise((resolve) => { resolveTurns = resolve; });
    },
    async stop() {},
  };
  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });
  const timer = intervals.at(-1);
  const state = adapter.childPulls.get("child-thread-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const eventCountBeforeDispose = events.length;

  const disposing = adapter.dispose();
  assert.equal(timer.active, false);
  assert.equal(adapter.childPulls.size, 0);
  resolveTurns({ data: [{ id: "child-turn-1", status: "completed", items: [{ type: "agentMessage", id: "late-child-message", text: "stale", phase: null }] }] });
  await disposing;
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(events.slice(eventCountBeforeDispose).some((event) => event.type === "tool_ended" && event.callId === "spawn-call-1" && event.isError));
  assert.equal(events.some((event) => event.type === "assistant_delta" && event.delta === "stale"), false);
});

test("a child response from a previous root session cannot update the new session", async () => {
  const { adapter, events } = adapterHarness();
  let resolveTurns;
  adapter.proc = {
    exited: false,
    request(method) {
      assert.equal(method, "thread/turns/list");
      return new Promise((resolve) => { resolveTurns = resolve; });
    },
    async stop() {},
  };
  adapter.onNotification("item/started", {
    threadId: "root-thread", turnId: "root-turn",
    item: {
      type: "collabAgentToolCall", id: "spawn-call-1", tool: "spawnAgent", status: "inProgress",
      senderThreadId: "root-thread", receiverThreadIds: ["child-thread-1"], agentsStates: {},
    },
  });
  const state = adapter.childPulls.get("child-thread-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));

  adapter.resetRun();
  adapter.thread = "next-root-thread";
  adapter.mapper.reset(adapter.thread);
  const eventCountAfterSwitch = events.length;
  resolveTurns({ data: [{ id: "old-child-turn", status: "completed", items: [{ type: "agentMessage", id: "late-child-message", text: "stale", phase: null }] }] });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(events.length, eventCountAfterSwitch);
  assert.equal(adapter.childPulls.size, 0);
  await adapter.dispose();
});

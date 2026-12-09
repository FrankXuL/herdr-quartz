import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import {
  answerAgyElicitation,
  handleAgyElicitationRequest,
} from "../runtime/herdr-chat/host/agy-elicitation.js";

function request(params, rpcId = "synthetic-1") {
  const asks = new Map();
  const events = [];
  const replies = [];
  const callbacks = {
    emit: (event) => events.push(event),
    respond: (id, result) => replies.push({ id, result }),
  };
  const askId = handleAgyElicitationRequest(rpcId, params, asks, callbacks);
  return { asks, askId, callbacks, events, replies, rpcId };
}

test("an ACP form becomes Chat questions and maps UI labels back to typed wire values", () => {
  const state = request({
    mode: "form",
    message: "Choose the deployment options",
    requestedSchema: {
      type: "object",
      required: ["environment", "attempts", "enabled", "features"],
      properties: {
        environment: {
          type: "string",
          title: "Environment",
          oneOf: [
            { const: "test", title: "Safe", description: "Use the test environment." },
            { const: "production", title: "Safe", description: "Use the production environment." },
          ],
        },
        attempts: { type: "integer", minimum: 1, maximum: 5 },
        enabled: { type: "boolean" },
        features: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: {
            anyOf: [
              { const: "fast", title: "Quick" },
              { const: "safe", title: "Careful" },
            ],
          },
        },
        note: { type: "string", title: "Note" },
        optionalMode: { type: "string", enum: ["auto", "manual"] },
      },
    },
  }, 47);

  assert.equal(state.askId, "agy-elicitation-47");
  const askEvent = state.events.find((event) => event.type === "ask");
  assert.ok(askEvent, "the adapter should emit an ask for the Chat dialog");
  const ask = askEvent.ask;
  assert.equal(ask.kind, "questions");
  assert.equal(ask.title, "Antigravity: Choose the deployment options");
  assert.deepEqual(ask.questions[0].options.map((option) => option.label), ["Safe", "Safe (2)"]);
  assert.equal(ask.questions[0].allowOther, false);
  assert.equal(ask.questions[1].allowOther, true);
  assert.equal(ask.questions[2].options[0].label, "Yes");
  assert.equal(ask.questions[2].options[1].label, "No");
  assert.equal(ask.questions[3].multiSelect, true);
  assert.deepEqual(ask.questions[3].options.map((option) => option.label), ["Quick", "Careful"]);
  assert.equal(ask.questions[4].allowOther, true);
  assert.equal(ask.questions[5].options.at(-1).label, "Skip");

  const answers = Object.fromEntries(ask.questions.map((question) => [question.id, ""]));
  answers[ask.questions[0].id] = "Safe (2)";
  answers[ask.questions[1].id] = "4";
  answers[ask.questions[2].id] = "No";
  answers[ask.questions[3].id] = ["Quick", "Careful"];
  answers[ask.questions[4].id] = "Deploy after review";
  answers[ask.questions[5].id] = "Skip";
  answerAgyElicitation(state.askId, { answers }, state.asks, state.callbacks);

  assert.deepEqual(state.replies, [{
    id: 47,
    result: {
      action: "accept",
      content: {
        environment: "production",
        attempts: 4,
        enabled: false,
        features: ["fast", "safe"],
        note: "Deploy after review",
      },
    },
  }]);
  assert.equal(state.asks.size, 0);
});

test("Chat cancellation returns the ACP cancel action and removes the pending ask", () => {
  const state = request({ mode: "form", message: "Continue?", requestedSchema: { properties: {} } });
  answerAgyElicitation(state.askId, { cancelled: true }, state.asks, state.callbacks);
  assert.deepEqual(state.replies, [{ id: "synthetic-1", result: { action: "cancel" } }]);
  assert.equal(state.asks.size, 0);
});

test("Agy's optional oneOf write-in sibling folds into the same question", () => {
  const params = {
    mode: "form",
    message: "Pick one",
    requestedSchema: {
      properties: {
        q1: {
          type: "string",
          title: "Which?",
          oneOf: [
            { const: "1", title: "alpha" },
            { const: "2", title: "beta" },
          ],
        },
        q1_other: { type: "string", title: "Other" },
      },
    },
  };

  const choiceState = request(params);
  const choiceAsk = choiceState.events.find((event) => event.type === "ask").ask;
  assert.equal(choiceAsk.questions.length, 1, "the optional sibling must not require a second answer");
  assert.equal(choiceAsk.questions[0].allowOther, true);
  answerAgyElicitation(choiceState.askId, {
    answers: { [choiceAsk.questions[0].id]: "beta" },
  }, choiceState.asks, choiceState.callbacks);
  assert.deepEqual(choiceState.replies[0].result, { action: "accept", content: { q1: "2" } });

  const writeInState = request(params, "write-in");
  const writeInQuestion = writeInState.events.find((event) => event.type === "ask").ask.questions[0];
  answerAgyElicitation(writeInState.askId, {
    answers: { [writeInQuestion.id]: "gamma" },
  }, writeInState.asks, writeInState.callbacks);
  assert.deepEqual(writeInState.replies[0].result, { action: "accept", content: { q1_other: "gamma" } });
});

test("Agy multi-select preserves exact string arrays and optional write-in text", () => {
  const params = {
    mode: "form",
    message: "Select tags",
    requestedSchema: {
      properties: {
        q1: {
          type: "array",
          title: "Tags",
          items: {
            anyOf: [
              { const: "1", title: "A, B" },
              { const: "2", title: "C" },
            ],
          },
        },
        q1_other: { type: "string", title: "Other" },
        q2: { type: "string", title: "Notes" },
      },
    },
  };

  const state = request(params);
  const ask = state.events.find((event) => event.type === "ask").ask;
  assert.equal(ask.questions.length, 2);
  assert.equal(ask.questions[0].multiSelect, true);
  assert.equal(ask.questions[0].allowOther, true);
  assert.equal(ask.questions[1].allowOther, true);
  const answers = {
    [ask.questions[0].id]: ["A, B", "C", "Teal"],
    [ask.questions[1].id]: "review later",
  };
  answerAgyElicitation(state.askId, { answers }, state.asks, state.callbacks);
  assert.deepEqual(state.replies[0].result, {
    action: "accept",
    content: { q1: ["1", "2"], q1_other: "Teal", q2: "review later" },
  });

  const writeInOnlyState = request(params, "write-in-only");
  const writeInOnlyAsk = writeInOnlyState.events.find((event) => event.type === "ask").ask;
  answerAgyElicitation(writeInOnlyState.askId, {
    answers: {
      [writeInOnlyAsk.questions[0].id]: ["Teal"],
      [writeInOnlyAsk.questions[1].id]: "Skip",
    },
  }, writeInOnlyState.asks, writeInOnlyState.callbacks);
  assert.deepEqual(writeInOnlyState.replies[0].result, {
    action: "accept",
    content: { q1_other: "Teal" },
  });
});

test("unsupported elicitation modes and form types are declined with a visible notice", () => {
  for (const params of [
    { mode: "url", message: "Open this link", url: "https://example.test" },
    { mode: "form", message: "Unsupported", requestedSchema: { properties: { choice: { type: "object" } } } },
  ]) {
    const state = request(params, "unsupported-1");
    assert.equal(state.askId, null);
    assert.equal(state.asks.size, 0);
    assert.deepEqual(state.replies, [{ id: "unsupported-1", result: { action: "decline" } }]);
    assert.equal(state.events.find((event) => event.type === "notice")?.level, "warning");
  }
});

test("invalid UI answers are declined instead of being coerced into malformed content", () => {
  const state = request({
    mode: "form",
    message: "Pick an option",
    requestedSchema: {
      required: ["count"],
      properties: { count: { type: "integer", minimum: 2, maximum: 4 } },
    },
  });
  const question = state.events.find((event) => event.type === "ask").ask.questions[0];
  answerAgyElicitation(state.askId, { answers: { [question.id]: "1.5" } }, state.asks, state.callbacks);
  assert.deepEqual(state.replies, [{ id: "synthetic-1", result: { action: "decline" } }]);
  assert.match(state.events.find((event) => event.type === "notice").text, /whole number/);
});

test("the vendored Chat AgyAdapter routes synthetic requests through the Chat dialog contract", async () => {
  const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");
  assert.match(source, /elicitation: \{ form: \{\} \}/);
  const start = source.indexOf("var AgyAdapter = class {");
  const end = source.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, "the vendored Chat bundle should contain its AgyAdapter class");
  const adapterSource = `${source.slice(start, end + 3)}\nAgyAdapter;`;
  const adapterClass = vm.runInNewContext(adapterSource, {
    AGY_TOOLS: {},
    AGY_PERMISSION_MODES: [],
    AgyMapper: class { reset() {} },
    str: (value) => typeof value === "string" && value.trim() ? value.trim() : undefined,
    mapPermissionKind: (kind) => kind === "allow_once" ? "allow" : kind === "reject_once" ? "deny" : "other",
    handleAgyElicitationRequest,
    answerAgyElicitation,
    normalizeAgyCommands: () => [],
  });
  const adapter = new adapterClass({});
  const events = [];
  const replies = [];
  adapter.host = { emit: (event) => events.push(event) };
  adapter.proc = {
    respond: (id, result) => replies.push({ id, result }),
    respondError: (id, code, message) => replies.push({ id, error: { code, message } }),
  };

  adapter.onServerRequest(901, "elicitation/create", {
    mode: "form",
    message: "Pick a color",
    requestedSchema: {
      properties: {
        q1: {
          type: "string",
          title: "Color",
          oneOf: [
            { const: "1", title: "Blue" },
            { const: "2", title: "Green" },
          ],
        },
        q1_other: { type: "string", title: "Other" },
      },
    },
  });
  const ask = events.find((event) => event.type === "ask")?.ask;
  assert.equal(ask?.kind, "questions");
  assert.equal(ask?.questions.length, 1);
  assert.equal(ask?.questions[0].allowOther, true);
  adapter.answer(ask.id, { answers: { [ask.questions[0].id]: "Green" } });
  assert.deepEqual(replies[0], { id: 901, result: { action: "accept", content: { q1: "2" } } });

  adapter.onServerRequest(902, "session/request_permission", {
    toolCall: { name: "write_file" },
    options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
  });
  const permissionAsk = events.find((event) => event.type === "ask" && event.ask.kind === "permission")?.ask;
  assert.ok(permissionAsk, "the existing permission flow remains routed to the same Chat contract");
  adapter.answer(permissionAsk.id, { choice: "allow_once" });
  assert.deepEqual(JSON.parse(JSON.stringify(replies[1])), {
    id: 902,
    result: { outcome: { outcome: "selected", optionId: "allow_once" } },
  });

  adapter.onServerRequest(903, "elicitation/create", {
    mode: "form",
    message: "Confirm",
    requestedSchema: { properties: { answer: { type: "boolean" } } },
  });
  const cancellationAsk = events.filter((event) => event.type === "ask").at(-1).ask;
  adapter.answer(cancellationAsk.id, { cancelled: true });
  assert.deepEqual(replies[2], { id: 903, result: { action: "cancel" } });
});

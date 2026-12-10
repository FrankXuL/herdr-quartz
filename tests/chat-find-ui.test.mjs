import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { buildRows } from "../mods/chat/rows.js";
import { space } from "../mods/chat/space.js";

const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, `${name} must be a standalone helper`);
  return source.slice(start, end + 2);
}

function extractMethod(name) {
  const start = source.indexOf(`  ${name}() {`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  assert.ok(end > start, `${name} must be a complete method`);
  return source.slice(start, end);
}

const helpers = ["hasFindItem", "projectItemRows", "projectFindRows", "findRowTop"].map(extractFunction).join("\n");
const { projectFindRows, findRowTop } = new Function(`${helpers}; return { projectFindRows, findRowTop };`)();
const chatRows = new Function("buildRows", "space", `return ({${extractMethod("chatRows")}}).chatRows;`)(buildRows, space);

function extractFindKeyHandler() {
  const findBarAt = source.indexOf("  chatFindBar(t) {");
  assert.ok(findBarAt >= 0, "chatFindBar must exist in mods/chat/main.js");
  const start = source.indexOf(".on_key_down((e, cx) => {", findBarAt);
  assert.ok(start >= 0, "chatFindBar must handle its keyboard events");
  const bodyStart = start + ".on_key_down((e, cx) => {".length;
  const bodyEnd = source.indexOf("\n      })", bodyStart);
  assert.ok(bodyEnd > bodyStart, "chatFindBar key handler must close");
  return new Function(`return function(e, cx) {${source.slice(bodyStart, bodyEnd)}\n};`)();
}

function extractFindSubmitHandler() {
  const match = source.match(/f\.input\.on\("submit", \((\w+), cx\) => this\.stepChatFind\(([^,]+), cx\)\);/);
  assert.ok(match, "the find input must bind one submit handler");
  return new Function(`return function(${match[1]}, cx) { return this.stepChatFind(${match[2]}, cx); };`)();
}

const itemRow = (item) => ({ id: item.id, kind: "item", item });

test("a direct row match leaves the ordinary timeline rows intact", () => {
  const rows = [itemRow({ id: "user-1", kind: "user" }), itemRow({ id: "assistant-1", kind: "assistant" })];
  const projected = projectFindRows(rows, new Map(), {
    itemId: "assistant-1", rowId: "assistant-1", expandKeys: [],
  });

  assert.equal(projected, rows);
});

test("chat.find opens a separate search input and keeps Enter keys out of the composer", () => {
  assert.ok(source.includes('if (c === "find") return this.openChatFind(cx);'));
  assert.ok(source.includes('f.input.on("submit", (_e, cx) => this.stepChatFind(1, cx));'));
  assert.ok(source.includes('.key_context("HerdrChatFind")'));
  assert.ok(source.includes('if (this.chatFind?.open) this.chatFind.input?.focus();'));
  assert.ok(source.includes('this.chatFind.pending = match?.rowId ?? null;'), "closing find retains the matched outer row in view");
  assert.ok(source.includes('findMatches(f.input.value(), this.store.items, rows, this.full)'), "search follows the displayed full-output map");
});

test("Shift+Enter steps backward once while Enter stays forward and Esc closes find", () => {
  const calls = [];
  let closeCount = 0;
  let stopped = 0;
  const chat = {
    stepChatFind(direction) { calls.push(direction); },
    closeChatFind() { closeCount++; },
  };
  const cx = { stop_propagation() { stopped++; } };
  const onKeyDown = extractFindKeyHandler();

  onKeyDown.call(chat, { key: "enter", modifiers: { shift: true } }, cx);
  assert.deepEqual(calls, [-1], "Shift+Enter moves to the previous match once");
  assert.equal(stopped, 1, "Shift+Enter is stopped before it can submit the input again");

  onKeyDown.call(chat, { key: "enter", modifiers: {} }, cx);
  assert.deepEqual(calls, [-1], "ordinary Enter remains available to the input submit handler");
  assert.equal(stopped, 1, "ordinary Enter keeps propagating to InputState");
  extractFindSubmitHandler().call(chat, {}, cx);
  assert.deepEqual(calls, [-1, 1], "ordinary Enter submits exactly one forward step");

  onKeyDown.call(chat, { key: "escape", modifiers: {} }, cx);
  assert.equal(closeCount, 1, "Esc still closes find");
  assert.equal(stopped, 2, "Esc remains stopped by the find bar");
});

test("chat.find searches rows built with the rendered delegation runs", () => {
  assert.ok(source.includes("const rows = (this.rows = this.chatRows());"), "rendering uses the same row builder as search");
  const rows = chatRows.call({
    store: {
      items: [
        { id: "user", kind: "user", text: "Needle", ts: 10 },
        { id: "assistant", kind: "assistant", text: "Answer", ts: 30 },
      ],
      state: { phase: "idle", dialog: null },
    },
    delegation: { runs: [{ id: "delegated", ts: 20 }] },
  });

  assert.deepEqual(rows.map(({ id }) => id), ["user", "delegated", "assistant"]);
});

test("a work-group match exposes its cards as individually measurable timeline rows", () => {
  const first = { id: "tool-1", kind: "tool" };
  const second = { id: "thinking-1", kind: "thinking" };
  const before = itemRow({ id: "user-1", kind: "user" });
  const group = { id: "g-tool-1", kind: "group", items: [first, second] };
  const after = itemRow({ id: "assistant-1", kind: "assistant" });
  const rows = [before, group, after];

  const projected = projectFindRows(rows, new Map(), {
    itemId: "thinking-1", rowId: "g-tool-1", expandKeys: ["g-tool-1", "thinking-1"],
  });

  assert.deepEqual(projected.map((row) => row.id), ["user-1", "tool-1", "thinking-1", "assistant-1"]);
  assert.equal(projected[0], before);
  assert.equal(projected.at(-1), after);
  assert.deepEqual(projected.slice(1, 3).map((row) => row.item), [first, second]);
});

test("an expanded agent path becomes separate rows through the matched descendant", () => {
  const root = { id: "agent-root", kind: "tool", detail: { type: "agent" } };
  const step = { id: "step-1", kind: "tool" };
  const nestedAgent = { id: "agent-nested", kind: "tool", detail: { type: "agent" } };
  const target = { id: "target-1", kind: "thinking" };
  const children = new Map([[root.id, [step, nestedAgent]], [nestedAgent.id, [target]]]);
  const before = itemRow({ id: "user-1", kind: "user" });
  const group = { id: "g-agent-root", kind: "group", items: [root] };
  const after = itemRow({ id: "assistant-1", kind: "assistant" });

  const projected = projectFindRows([before, group, after], children, {
    itemId: "target-1", rowId: "g-agent-root",
    expandKeys: ["g-agent-root", "kids:agent-root", "kids:agent-nested", "target-1"],
  });

  assert.deepEqual(projected.map((row) => row.id), [
    "user-1", "agent-root", "step-1", "agent-nested", "target-1", "assistant-1",
  ]);
  assert.deepEqual(projected.slice(1, 5).map((row) => row.item), [root, step, nestedAgent, target]);
  assert.deepEqual(projected.slice(1, 5).map((row) => row.findDepth), [0, 1, 1, 2]);
  assert.equal(findRowTop(projected, "target-1", { h: (row) => row.id === "user-1" ? 80 : 40 }), 200,
    "the nested hit's independent row offset includes each preceding timeline row");
});

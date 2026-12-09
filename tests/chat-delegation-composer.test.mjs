import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const composerSource = await readFile(new URL("../mods/chat/composer.js", import.meta.url), "utf8");
const menusSource = await readFile(new URL("../mods/chat/menus.js", import.meta.url), "utf8");
const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

class FakeTextareaState {
  static new() { return new FakeTextareaState(); }

  constructor() {
    this.text = "";
    this.inlineTokens = [];
    this.range = { start: 0, end: 0 };
    this.handlers = new Map();
  }

  set_auto_grow() { return this; }
  on(name, handler) { this.handlers.set(name, handler); }
  set_value(value) {
    this.text = typeof value === "string" ? value : value.text;
    this.inlineTokens = typeof value === "string" ? [] : value.tokens.map((token) => structuredClone(token));
  }
  value() { return this.text; }
  tokens() { return this.inlineTokens.map((token) => structuredClone(token)); }
  set_selected_range(range) { this.range = { ...range }; }
  replace_with_token(token) { this.replaceValue(token.text, token); }
  replace(value) { this.replaceValue(value, null); }

  replaceValue(value, insertedToken) {
    const { start, end } = this.range;
    const delta = value.length - (end - start);
    const keep = [];
    for (const entry of this.inlineTokens) {
      if (entry.range.end <= start) keep.push(entry);
      else if (entry.range.start >= end) keep.push({
        ...entry,
        range: { start: entry.range.start + delta, end: entry.range.end + delta },
      });
    }
    if (insertedToken) keep.push({ range: { start, end: start + value.length }, token: insertedToken });
    this.text = `${this.text.slice(0, start)}${value}${this.text.slice(end)}`;
    this.inlineTokens = keep.sort((a, b) => a.range.start - b.range.start);
    this.range = { start: start + value.length, end: start + value.length };
  }
}

class FakeElement {
  constructor() { this.children = []; }
  id(value) { this.idValue = value; return this; }
  h() { return this; }
  px() { return this; }
  gap() { return this; }
  items_center() { return this; }
  rounded() { return this; }
  text_size() { return this; }
  font_medium() { return this; }
  bg() { return this; }
  text_color() { return this; }
  cursor_pointer() { return this; }
  hover() { return this; }
  child(value) { this.children.push(value); return this; }
  on_click(handler) { this.click = handler; return this; }
}

function moduleBody(source) {
  return source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadComposerModule() {
  return new Function(
    "TextareaState", "Textarea", "div", "v_flex", "h_flex", "alpha", "baseName", "fileChip", "icon", "thumbnail", "follow", "keyHint", "PLATFORM",
    `${moduleBody(composerSource)}\nreturn { Composer, skillToken, delegationToken, rank };`,
  )(FakeTextareaState, {}, () => new FakeElement(), () => new FakeElement(), () => new FakeElement(), () => ({}), (path) => path.split("/").at(-1), () => new FakeElement(), () => new FakeElement(), () => new FakeElement(), () => {}, () => null, { pasteChords: [], submitChord: "enter" });
}

function makeComposer({ skills = [] } = {}) {
  const { Composer } = loadComposerModule();
  return new Composer(null, { skills: () => skills });
}

function extractMethod(source, signature, bindings = {}) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find method ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (lineComment) { if (ch === "\n") lineComment = false; continue; }
    if (blockComment) { if (ch === "*" && next === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") { lineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > open, `could not find the end of method ${signature}`);
  const method = source.slice(start, end).trim();
  const name = /(?:async\s+)?([\w$]+)\s*\(/.exec(signature)?.[1];
  assert.ok(name, `could not parse method name from ${signature}`);
  return new Function(...Object.keys(bindings), `return ({ ${method} }).${name};`)(...Object.values(bindings));
}

test("a leading @ menu ranks matching new-task providers before workspace files", () => {
  assert.match(menusSource, /export function mentionItems\(/, "menus should expose the combined, ranked mention list");
  const { mentionItems } = new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "icon", "plural", "uiScale", "rank", "PLATFORM",
    `${moduleBody(menusSource)}\nreturn { mentionItems };`,
  )({}, {}, {}, {}, {}, () => ({}), (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`, () => 1, loadComposerModule().rank, {});

  assert.deepEqual(mentionItems(["codex", "claude", "pi"], ["src/codex.md", "src/main.ts"], "co", "codex"), [
    { kind: "provider", provider: "codex", label: "New task · Codex", current: true },
    "src/codex.md",
    "src/main.ts",
  ]);
  assert.deepEqual(mentionItems(["codex", "claude"], [], "new"), [], "the fixed New task label should not make every provider match");
});

test("only a composer-leading @ opens the combined target menu; later @ remains a file reference", () => {
  const composer = makeComposer();
  composer.set("@co");
  assert.deepEqual(composer.wanted(), { kind: "mentions", query: "co", start: 0 });

  composer.set("summarize @co");
  assert.deepEqual(composer.wanted(), { kind: "files", query: "co", start: 10 });
});

test("editing past the target boundary removes the route, and file completion still works without a menu", () => {
  const composer = makeComposer();
  composer.set("@codex task", { provider: "codex", label: "New task · Codex" });
  composer.set("@codexfile is a reference", { provider: "codex", label: "New task · Codex" });
  assert.equal(composer.delegationTarget(), null, "a provider prefix must not swallow a longer @file name");

  composer.set("@src");
  assert.equal(composer.insertFile("src/main.ts"), true);
  assert.equal(composer.value, "@src/main.ts ");
});

test("selecting a provider creates a removable inline target pill while payload keeps only prompt and file refs", () => {
  const composer = makeComposer({ skills: [{ command: "skill:review", name: "Review" }] });
  composer.set("@co");
  composer.menu = { kind: "mentions", query: "co", start: 0 };
  composer.insertDelegation("codex", "New task · Codex");
  composer.set("@codex /skill:review @src/main.ts", { provider: "codex", label: "New task · Codex" });

  assert.deepEqual(composer.delegationTarget(), { provider: "codex", label: "New task · Codex" });
  assert.deepEqual(composer.tokens().map((token) => token.token.id), ["delegation:codex", "skill:skill:review"]);
  assert.equal(composer.message(), "/skill:review @src/main.ts");
  const token = composer.tokens().find((item) => item.token.id === "delegation:codex");
  const pill = composer.pillEl({ token: token.token, line_height: 20, selected: false }, { accent: "accent", hover: "hover" });
  const visit = (el) => el instanceof FakeElement ? [el, ...el.children.flatMap(visit)] : [];
  const remove = visit(pill).find((el) => el.idValue === "delegation-pill-remove");
  assert.ok(remove?.click, "the inline target pill should render its delete affordance");
  remove.click({ stop_propagation() {} }, { stop_propagation() {}, notify() {} });
  assert.equal(composer.delegationTarget(), null, "the target can be removed without deleting the prompt");
});

test("a failed concurrent delegation keeps its target and images in a separate recoverable draft", async () => {
  assert.match(mainSource, /sendDelegation\(cx\)/, "delegation sends should have their own async path");
  const sendDelegation = extractMethod(mainSource, "  sendDelegation(cx) {", { message: (error) => error?.message ?? String(error) });
  const called = [];
  const detached = [];
  const composer = {
    value: "",
    chips: [],
    recoveries: [],
    current: null,
    draft() { return this.current; },
    clear() { this.value = ""; this.chips = []; this.current = null; },
    restoreDraft(draft) { this.current = structuredClone(draft); },
    holdDraft() { return "pending"; },
    releaseDraft() {},
    addRecovery(draft) { this.recoveries.push(structuredClone(draft)); },
    hasDraft() { return Boolean(this.current?.provider || this.current?.text || this.current?.message || this.current?.images?.length); },
  };
  let rejectDispatch;
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { dispatch(payload) { called.push(payload); return new Promise((_resolve, reject) => { rejectDispatch = reject; }); } },
    req(op, args) { detached.push([op, args]); return Promise.resolve({}); },
    flash(text) { this.lastFlash = text; },
    debug: { mark() {} },
  };
  const draft = {
    provider: "claude",
    label: "New task · Claude",
    text: "@claude inspect @src/main.ts",
    message: "inspect @src/main.ts",
    images: [{ path: "/tmp/screenshot.png", size: { w: 640, h: 480 } }],
  };
  composer.current = draft;
  const sending = sendDelegation.call(main, cx);
  await Promise.resolve();
  composer.current = { provider: "pi", label: "New task · Pi", text: "@pi compare these", message: "compare these", images: [] };
  rejectDispatch(new Error("child start failed"));
  await sending;
  await cx.task;

  assert.deepEqual(called, [{ provider: "claude", text: "inspect @src/main.ts", images: ["/tmp/screenshot.png"] }]);
  assert.deepEqual(composer.recoveries, [draft], "a failed target must remain explicit when another draft exists");
  assert.deepEqual(detached, [], "failed dispatch must keep the primary image copies for recovery");
  assert.match(main.lastFlash, /child start failed/);
});

test("a successful delegation releases attached primary copies and leaves a pending attach to its late callback", async () => {
  const sendDelegation = extractMethod(mainSource, "  sendDelegation(cx) {", { message: (error) => error?.message ?? String(error) });
  const attachImage = extractMethod(mainSource, "  attachImage(chip, cx) {");
  const calls = [];
  const attached = { path: "/app/data/attached/ready.png", size: { w: 640, h: 480 }, pending: false };
  const pending = { path: "/tmp/pending.png", size: null, pending: true };
  const draft = { provider: "codex", label: "New task · Codex", text: "@codex inspect", message: "inspect", images: [attached, pending] };
  const composer = {
    current: draft,
    draft() { return this.current; },
    clear() { this.current = null; },
    holdDraft() { return "pending"; },
    releaseDraft(id) { calls.push(["releaseDraft", id]); },
    hasDraft() { return false; },
    ownsChip() { return false; },
    chips: [],
  };
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  let resolveAttach;
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { dispatch: async () => ({ status: "running" }) },
    req(op, args) {
      calls.push([op, args]);
      if (op === "attach_image") return new Promise((resolve) => { resolveAttach = resolve; });
      return Promise.resolve({});
    },
    flash() {},
    debug: { mark() {} },
  };

  sendDelegation.call(main, cx);
  await cx.task;
  assert.deepEqual(calls.filter(([op]) => op === "detach_image"), [
    ["detach_image", { path: attached.path }],
  ], "only a primary host copy should be released after a successful dispatch");

  const attachCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  attachImage.call(main, pending, attachCx);
  await Promise.resolve();
  resolveAttach({ path: "/app/data/attached/late.png", size: { w: 320, h: 240 } });
  await attachCx.task;
  assert.deepEqual(calls.filter(([op]) => op === "detach_image"), [
    ["detach_image", { path: attached.path }],
    ["detach_image", { path: "/app/data/attached/late.png" }],
  ], "a late attach should release its new copy exactly once");
});

test("child chats keep file mentions and normal sends without delegation providers", async () => {
  assert.match(mainSource, /if\s*\(!this\.sub\)\s*\{\s*this\.delegation\s*=\s*new DelegationController\(/,
    "only a primary agent chat should own a delegation controller");
  const delegationProviders = extractMethod(mainSource, "  delegationProviders() {", { message: (error) => error?.message ?? String(error) });
  const updateMenu = extractMethod(mainSource, "  updateMenu(cx) {", {
    mentionItems(providers, files) { seen.providers = providers; return files; },
  });
  const seen = {};
  const composer = {
    menu: null,
    wanted: () => ({ kind: "mentions", query: "src", start: 0 }),
  };
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  const child = {
    composer,
    delegation: null,
    delegationProviders,
    req: async () => ({ files: ["src/main.js"] }),
    providerId: () => "claude",
    debug: { mark() {} },
  };
  updateMenu.call(child, cx);
  await cx.task;
  assert.deepEqual(composer.menu.items, ["src/main.js"]);
  assert.deepEqual(seen.providers, [],
    "peek/sub chats should retain workspace file completion without provider choices");

  const send = extractMethod(mainSource, '  send(cx, mode = "auto") {', {
    NotTaken: class NotTaken extends Error {},
    message: (error) => error?.message ?? String(error),
  });
  const sent = [];
  composer.value = "@codex inspect this";
  composer.chips = [];
  composer.target = { provider: "codex", label: "New task · Codex" };
  composer.delegationTarget = function() { return this.target; };
  composer.removeDelegation = function() { this.target = null; };
  composer.message = function() { return this.target ? "inspect this" : this.value; };
  composer.clear = function() { this.value = ""; this.chips = []; };
  const sendCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  Object.assign(child, {
    editingQueued: null,
    updater: { canRestart: () => false },
    commandList: () => [],
    timeline: { toBottom() {} },
    req(op, args) { sent.push([op, args]); return Promise.resolve({}); },
    delegation: null,
    sendDelegation() { assert.fail("a child chat must not dispatch a provider pill"); },
  });
  send.call(child, sendCx);
  await sendCx.task;
  assert.deepEqual(sent, [["send", { text: "@codex inspect this", mode: "auto" }]],
    "a no-controller pill should be treated as ordinary text when sent in a child chat");
});

test("sending a provider-target draft uses delegation dispatch before the primary send path", () => {
  const send = extractMethod(mainSource, '  send(cx, mode = "auto") {');
  const calls = [];
  const main = {
    composer: { delegationTarget: () => ({ provider: "codex", label: "New task · Codex" }) },
    delegation: {},
    sendDelegation(cx) { calls.push(["delegation", cx]); return "delegated"; },
  };
  const cx = {};
  assert.equal(send.call(main, cx), "delegated");
  assert.deepEqual(calls, [["delegation", cx]]);
});

test("a pending dropped image remains owned while its draft is in flight or saved for recovery", () => {
  const composer = makeComposer();
  const chip = composer.addChip("/tmp/drop.png", { pending: true });
  const draft = composer.draft();
  const pending = composer.holdDraft(draft);
  composer.clear();
  assert.equal(composer.ownsChip(chip), true);

  composer.addRecovery(draft, "failed");
  composer.releaseDraft(pending);
  assert.equal(composer.ownsChip(chip), true);
  composer.restoreDraft(draft);
  assert.equal(composer.chips[0], chip, "restoring should keep the attach_image chip identity");
  assert.equal(composer.chips[0].path, "/tmp/drop.png");
});

test("the main composer installs provider choices without changing its normal send and footer shortcuts", () => {
  assert.match(mainSource, /this\.delegation\s*=\s*new DelegationController/);
  assert.match(mainSource, /this\.send\(cx\);/);
  assert.match(mainSource, /keyName\("followUp", null\)/);
  assert.match(mainSource, /this\.delegation\?\.runs/);
});

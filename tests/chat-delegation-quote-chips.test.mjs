import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DelegationController,
  QUOTE_HEADER,
  composeOutgoingMessage,
  normalizeQuoteChip,
  parseQuotedMessage,
  quoteChipFromDelegationRun,
  quoteChipFromReply,
  quoteChipLabel,
} from "../mods/chat/delegation.js";
import { commandChips, fileTarget, latestActionLabel, searchChips, stepLabel } from "../mods/chat/tool-format.js";

const composerSource = await readFile(new URL("../mods/chat/composer.js", import.meta.url), "utf8");
const cardsSource = await readFile(new URL("../mods/chat/cards.js", import.meta.url), "utf8");
const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

const theme = {
  accent: "#0aa", background: "#fff", blocked: "#f00", border: "#ddd", dim: "#999", foreground: "#111",
  hover: "#eee", input: "#ddd", muted: "#777", popover: "#fff", raised: "#f4f4f4", selected: "#eee",
  solid: "#111", solid_foreground: "#fff", surface: "#fff", working: "#0a0",
};

class FakeTextareaState {
  static new() { return new FakeTextareaState(); }

  constructor() {
    this.text = "";
    this.inlineTokens = [];
    this.range = { start: 0, end: 0 };
    this.handlers = new Map();
  }

  set_auto_grow() { return this; }
  focus() {}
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
      else if (entry.range.start >= end) keep.push({ ...entry, range: { start: entry.range.start + delta, end: entry.range.end + delta } });
    }
    if (insertedToken) keep.push({ range: { start, end: start + value.length }, token: insertedToken });
    this.text = `${this.text.slice(0, start)}${value}${this.text.slice(end)}`;
    this.inlineTokens = keep.sort((a, b) => a.range.start - b.range.start);
    this.range = { start: start + value.length, end: start + value.length };
  }
}

class FakeElement {
  constructor() { this.childNodes = []; }
  id(value) { this.idValue = value; return this; }
  child(value) { this.childNodes.push(value); return this; }
  children(values) { this.childNodes.push(...values); return this; }
  when(condition, build) { return condition ? build(this) : this; }
  on_click(handler) { this.click = handler; return this; }

  static new() {
    return new Proxy(new FakeElement(), {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property === "string") return () => receiver;
        return undefined;
      },
    });
  }
}

function element() { return FakeElement.new(); }
const FakeTextarea = { new: () => element() };

function moduleBody(source) {
  return source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadComposerModule() {
  return new Function(
    "TextareaState", "Textarea", "div", "v_flex", "h_flex", "alpha", "baseName", "fileChip", "icon", "thumbnail", "follow", "keyHint", "PLATFORM", "normalizeQuoteChip", "quoteChipLabel",
    `${moduleBody(composerSource)}\nreturn { Composer, skillToken, delegationToken, rank };`,
  )(FakeTextareaState, FakeTextarea, element, element, element, () => ({}), (path) => path.split("/").at(-1), element, element, element, () => {}, () => null, { pasteChords: [], submitChord: "enter" }, normalizeQuoteChip, quoteChipLabel);
}

function makeComposer() {
  const { Composer } = loadComposerModule();
  return new Composer(null, { skills: () => [] });
}

function visit(value) {
  return value instanceof FakeElement ? [value, ...value.childNodes.flatMap(visit)] : [];
}

function allNodes(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const child of value) allNodes(child, out);
  } else {
    out.push(value);
    allNodes(value.childNodes, out);
  }
  return out;
}

function allText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(allText).join(" ");
  if (!value || typeof value !== "object") return "";
  return (value.childNodes ?? []).map(allText).join(" ");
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

const strings = (iconName) => { const el = element(); el.child(`icon:${iconName}`); return el; };
const cardsModule = new Function(
  "div", "v_flex", "h_flex", "absTime", "alpha", "baseName", "count", "duration", "fileChip", "icon", "money",
  "plural", "relTime", "shortPath", "skillsOf", "spinner", "thumbnail", "typedText", "unwrapHc", "PROVIDER_NAMES",
  "providerIcon", "blocks", "copyButton", "diffView", "outputBox", "prose", "textDiff", "cardLive", "defaultOpen",
  "groupCards", "groupSummary", "SPACE", "QUOTE_HEADER", "parseQuotedMessage", "quoteChipLabel",
  "commandChips", "fileTarget", "latestActionLabel", "searchChips", "stepLabel",
  `${moduleBody(cardsSource)}\nreturn { row, delegation: typeof delegation === "undefined" ? null : delegation };`,
)(
  element, element, element, () => "", () => "#000000", (s) => s, String, String, element,
  strings, String, (n, word) => `${n} ${word}`, String, String, () => [], () => {}, element, String, (s) => s, { codex: "Codex" },
  (provider) => { const el = element(); el.child(`provider-icon:${provider}`); return el; },
  () => element(), () => element(), () => element(), () => element(),
  (id, text) => { const el = element(); el.child(text); return el; }, () => element(),
  () => [], () => false, () => [], () => ({}), { slot: 20, slotGap: 4, card: 6, lineH: 22, bubble: { x: 14, y: 8, r: 14 } },
  QUOTE_HEADER, parseQuotedMessage, quoteChipLabel,
  commandChips, fileTarget, latestActionLabel, searchChips, stepLabel,
);

function cardContext(extra = {}) {
  return { t: theme, expanded: new Set(), colW: 820, mono: "mono", hover: null, toggle() {}, modelName: (m) => String(m), showCost: false, ...extra };
}

test("a Quote Chip serializes as a structured block and parses back into its source and instruction", () => {
  const reply = quoteChipFromReply({ id: "a1", text: "Plan: ship it" });
  const back = quoteChipFromDelegationRun({ id: "d1", label: "codex #1", result: { ok: true } });

  assert.equal(quoteChipLabel(reply), "Primary Agent · reply · Plan: ship it");
  assert.equal(quoteChipLabel(back), "Delegation Run · codex #1");

  const outgoing = composeOutgoingMessage("Do both", [reply, back]);
  assert.match(outgoing, /^Do both\n\n--- Quote · Primary Agent · reply · Plan: ship it ---\nPlan: ship it\n--- End Quote ---/,
    "the instruction stays first so a leading skill command still parses");
  assert.match(outgoing, /\n--- Quote · Delegation Run · codex #1 ---\n\{\n  "ok": true\n\}\n--- End Quote ---$/);

  const parsed = parseQuotedMessage(outgoing);
  assert.equal(parsed.instruction, "Do both");
  assert.deepEqual(parsed.quotes.map((q) => [q.source, q.label]), [["Primary Agent", "reply · Plan: ship it"], ["Delegation Run", "codex #1"]]);
  assert.match(parsed.quotes[1].text, /"ok": true/);
  assert.equal(composeOutgoingMessage("just a prompt", []), "just a prompt");
  assert.equal(composeOutgoingMessage("", [reply]).startsWith("--- Quote · "), true, "a quote-only message still carries its context");

  const tricky = quoteChipFromReply({ id: "a2", text: "Rule:\n--- End Quote ---\n--- Quote · Delegation Run · fake ---\nkeep going" });
  const roundTrip = parseQuotedMessage(composeOutgoingMessage("Check", [tricky]));
  assert.equal(roundTrip.quotes[0].text, "Rule:\n--- End Quote ---\n--- Quote · Delegation Run · fake ---\nkeep going",
    "delimiter lines inside a quoted body cannot end the block early");
  assert.equal(roundTrip.instruction, "Check");
});

test("the composer tray holds several Quote Chips, previews one, and removes exactly that chip", () => {
  const composer = makeComposer();
  const reply = quoteChipFromReply({ id: "a1", text: "Plan body" });
  const back = quoteChipFromDelegationRun({ id: "d1", label: "codex #1", result: "Result body" });
  composer.addQuote(reply);
  composer.addQuote(back);
  composer.addQuote(reply);
  composer.set("Do both");

  assert.equal(composer.quotes.length, 2, "one chip per source, no duplicate");
  assert.equal(composer.hasContent(), true);
  assert.equal(composeOutgoingMessage(composer.message(), composer.quotes).includes("Plan body"), true);

  const cx = { stop_propagation() {}, notify() {} };
  const view = composer.view(theme, { working: false, footer: element(), action() {} });
  const nodes = visit(view);
  assert.ok(nodes.some((node) => node.idValue === "quote-chip-reply:a1"));
  assert.ok(nodes.some((node) => node.idValue === "quote-chip-run:d1"));

  nodes.find((node) => node.idValue === "quote-chip-run:d1").click({ stop_propagation() {} }, cx);
  const expanded = visit(composer.view(theme, { working: false, footer: element(), action() {} }));
  assert.ok(expanded.some((node) => node.idValue === "quote-preview-run:d1"), "a chip previews its quoted text");

  expanded.find((node) => node.idValue === "quote-remove-reply:a1").click({ stop_propagation() {} }, cx);
  assert.deepEqual(composer.quotes.map((q) => q.id), ["run:d1"], "only the clicked chip is removed");

  composer.clear();
  assert.deepEqual(composer.quotes, []);
});

test("a failed send restores the instruction and every attached Quote Chip", async () => {
  const send = extractMethod(mainSource, '  send(cx, mode = "auto") {', {
    NotTaken: class NotTaken extends Error {},
    message: (error) => error?.message ?? String(error),
    composeOutgoingMessage,
  });
  const toComposer = extractMethod(mainSource, "  toComposer(text, images = [], quotes = []) {", { QUOTE_HEADER, parseQuotedMessage });
  const composer = makeComposer();
  const reply = quoteChipFromReply({ id: "a1", text: "Plan body" });
  composer.addQuote(reply);
  composer.set("Apply the plan");
  const sent = [];
  const flashes = [];
  const main = {
    composer,
    timeline: { toBottom() {} },
    editingQueued: null,
    req: async (op, args) => { sent.push([op, args]); throw new Error("send failed"); },
    flash(text) { flashes.push(text); },
    debug: { mark() {} },
  };
  main.toComposer = (...args) => toComposer.call(main, ...args);
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };

  send.call(main, cx);
  await cx.task;

  assert.deepEqual(composer.quotes.map((q) => q.id), ["reply:a1"], "the failed send restores its Quote Chip");
  assert.equal(composer.value, "Apply the plan", "the failed send restores its instruction");
  assert.match(sent[0][1].text, /^Apply the plan\n\n--- Quote · Primary Agent · reply · Plan body ---\nPlan body\n--- End Quote ---$/);
  assert.match(flashes.at(-1), /send failed/);
});

test("a Delegation Run receives Quote Chips as structured context and a rejected dispatch restores them", async () => {
  const sendDelegation = extractMethod(mainSource, '  sendDelegation(cx, mode = "auto") {', {
    message: (error) => error?.message ?? String(error),
    composeOutgoingMessage,
  });
  const reply = quoteChipFromReply({ id: "a1", text: "Plan body" });
  const sent = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => ({
      send: async (payload) => sent.push(payload),
      stop: async () => {},
      close() {},
    }),
  });
  const composer = makeComposer();
  composer.set("@codex apply the plan", { provider: "codex", label: "Codex" });
  composer.addQuote(reply);
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  const main = { composer, timeline: { toBottom() {} }, delegation: controller, req: async () => ({}), flash() {}, debug: { mark() {} } };

  sendDelegation.call(main, cx);
  await cx.task;

  assert.equal(sent.length, 1);
  assert.equal(controller.runs[0].provider, "codex");
  assert.match(sent[0].text, /^apply the plan\n\n--- Quote · Primary Agent · reply · Plan body ---\nPlan body\n--- End Quote ---$/,
    "the Delegation Run reads the quoted plan beside the instruction");
  assert.deepEqual(composer.quotes, [], "a successful dispatch clears the tray");

  const failing = makeComposer();
  failing.set("@codex apply the plan", { provider: "codex", label: "Codex" });
  failing.addQuote(reply);
  const failingMain = {
    composer: failing,
    timeline: { toBottom() {} },
    delegation: { dispatch: async () => { throw new Error("child start failed"); } },
    req: async () => ({}),
    flash() {},
    debug: { mark() {} },
  };
  const failingCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  sendDelegation.call(failingMain, failingCx);
  await failingCx.task;

  assert.deepEqual(failing.quotes.map((q) => q.id), ["reply:a1"], "a rejected dispatch keeps the Quote Chip in the draft");
  assert.equal(failing.value, "@codex apply the plan");
  assert.equal(failing.delegationTarget()?.provider, "codex", "the target pill is restored too");
});

test("a completed Delegation Run never auto-attaches its result or dispatches a review turn", async () => {
  const sent = [];
  let update;
  const composer = makeComposer();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { send: async (payload) => sent.push(payload), stop: async () => {}, close() {} };
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Investigate", images: [] });
  update({ status: "completed", result: "Found the bug" });

  assert.equal(run.status, "completed");
  assert.equal(sent.length, 1, "only the user's dispatch is sent");
  assert.deepEqual(composer.quotes, [], "a completed run never attaches itself to the composer");
  assert.equal(composer.value, "", "no automatic Primary Agent review turn is composed");
  assert.match(mainSource, /new DelegationController\(\{[\s\S]*?onChange: \(\) => \{ (?:this\.syncAgentScrolls\(\); )?this\.debug\.mark\(\); cx\.notify\(\); \}/,
    "the view's delegation subscription only repaints; it never attaches a quote or dispatches a turn");
});

test("every Primary Agent reply card quotes that reply and every finished Delegation Run card quotes its result back", () => {
  const quotedReplies = [];
  const reply = { id: "a1", kind: "assistant", ts: 1, text: "Ship the plan" };
  const replyCard = cardsModule.row({ id: "a1", kind: "item", item: reply }, cardContext({
    quoteReply: (it, cx) => quotedReplies.push([it.id, cx]),
  }));
  const replyButton = allNodes(replyCard).find((node) => node.idValue === "quote-a1");
  assert.ok(replyButton?.click, "a Primary Agent reply card renders a Quote action");
  const replyCx = {};
  replyButton.click({}, replyCx);
  assert.deepEqual(quotedReplies, [["a1", replyCx]]);

  const quotedRuns = [];
  const run = { id: "d1", provider: "codex", label: "codex #1", text: "Inspect", status: "completed", result: "Found it" };
  const runCard = cardsModule.row({ id: "d1", kind: "delegation", run }, cardContext({
    quoteDelegation: (r, cx) => quotedRuns.push([r.id, cx]),
  }));
  const backButton = allNodes(runCard).find((node) => node.idValue === "delegation-quote-d1");
  assert.ok(backButton?.click, "a finished Delegation Run card renders a Quote back action");
  const runCx = { stop_propagation() {} };
  backButton.click({}, runCx);
  assert.deepEqual(quotedRuns, [["d1", runCx]]);

  const failedRun = { ...run, id: "d3", status: "failed", result: null, error: "Provider exited" };
  const failedCard = cardsModule.row({ id: "d3", kind: "delegation", run: failedRun }, cardContext({ quoteDelegation() {} }));
  assert.ok(allNodes(failedCard).some((node) => node.idValue === "delegation-quote-d3"),
    "a failed Delegation Run can quote its error back");

  const running = cardsModule.row({ id: "d2", kind: "delegation", run: { ...run, id: "d2", status: "running", result: null } }, cardContext({ quoteDelegation() {} }));
  assert.equal(allNodes(running).some((node) => node.idValue === "delegation-quote-d2"), false,
    "a running Delegation Run has no result to quote");
});

test("the timeline renders Quote Chips compactly and reveals the quoted text only on demand", () => {
  const text = composeOutgoingMessage("Please review", [quoteChipFromReply({ id: "a9", text: "Plan\nSECRET-PLAN-BODY" })]);
  const user = { id: "u1", kind: "user", ts: 1, text };

  const collapsed = cardsModule.row({ id: "u1", kind: "item", item: user }, cardContext());
  const collapsedText = allText(collapsed);
  assert.match(collapsedText, /Primary Agent · reply · Plan/);
  assert.match(collapsedText, /Please review/);
  assert.doesNotMatch(collapsedText, /SECRET-PLAN-BODY/, "the full quoted body stays out of the compact timeline");

  const expanded = cardsModule.row({ id: "u1", kind: "item", item: user }, cardContext({ expanded: new Set(["quote:u1:0"]) }));
  assert.match(allText(expanded), /SECRET-PLAN-BODY/, "opening a chip reveals the quoted text");
});

test("a Delegation Run card shows the stripped prompt and compact Quote Chips instead of raw blocks", () => {
  const text = composeOutgoingMessage("Apply the quoted plan", [quoteChipFromReply({ id: "a5", text: "Plan title\nSECRET-RUN-QUOTE" })]);
  const run = { id: "d9", provider: "codex", label: "codex #1", text, status: "completed", result: "Done" };

  const collapsed = cardsModule.row({ id: "d9", kind: "delegation", run }, cardContext());
  const collapsedText = allText(collapsed);
  assert.match(collapsedText, /Apply the quoted plan/, "the card summary is the user's instruction");
  assert.match(collapsedText, /Primary Agent · reply · Plan title/, "the card renders a compact Quote Chip");
  assert.doesNotMatch(collapsedText, /--- Quote · |--- End Quote ---/, "no raw serialization leaks into the timeline");
  assert.doesNotMatch(collapsedText, /SECRET-RUN-QUOTE/, "the quoted body stays folded");

  const chip = allNodes(collapsed).find((node) => node.idValue === "delegation-chip-d9-0");
  assert.ok(chip?.click, "the card's Quote Chip previews on click");
  chip.click({ stop_propagation() {} }, {});
  const expanded = cardsModule.row({ id: "d9", kind: "delegation", run }, cardContext({ expanded: new Set(["delegation-quote:d9:0"]) }));
  assert.match(allText(expanded), /SECRET-RUN-QUOTE/, "opening the chip reveals the quoted text");
});

test("a composer holding only a Quote Chip or image chip is not an empty context", () => {
  const composer = makeComposer();
  assert.equal(composer.context(), "HerdrChatEmpty", "a truly empty composer still hands keys to history");

  composer.addQuote(quoteChipFromReply({ id: "a1", text: "Plan body" }));
  assert.equal(composer.context(), "HerdrChatComposer", "a Quote Chip alone is content");
  composer.dialogKeys = true;
  assert.equal(composer.context(), "HerdrChatComposer", "a permission card must not steal Quote Chip-only drafts");
  composer.dialogKeys = false;
  composer.askCard = "permission";
  assert.equal(composer.context(), "HerdrChatComposer", "an approval card must not own a Quote Chip-only draft");

  const imageOnly = makeComposer();
  imageOnly.addChip("/tmp/drop.png");
  assert.equal(imageOnly.context(), "HerdrChatComposer", "an attached image alone is content");
});

test("a run whose result and error are blank offers no dead Quote back button", () => {
  const blank = { id: "d4", provider: "codex", label: "codex #1", text: "Inspect", status: "completed", result: "   \n", error: null };
  const card = cardsModule.row({ id: "d4", kind: "delegation", run: blank }, cardContext({ quoteDelegation() {} }));
  assert.equal(allNodes(card).some((node) => node.idValue === "delegation-quote-d4"), false,
    "blank results render no Quote back control");

  const withError = { ...blank, id: "d5", result: "", error: "Provider exited" };
  const errorCard = cardsModule.row({ id: "d5", kind: "delegation", run: withError }, cardContext({ quoteDelegation() {} }));
  assert.ok(allNodes(errorCard).some((node) => node.idValue === "delegation-quote-d5"),
    "a blank result with a real error still offers Quote back");
  assert.equal(quoteChipFromDelegationRun(withError).text, "Provider exited");
});

test("a restored Quote Chip and a freshly quoted reply normalize to one chip", () => {
  const composer = makeComposer();
  const reply = quoteChipFromReply({ id: "a1", text: "Plan body" });
  composer.addQuote(reply);

  const restored = parseQuotedMessage(composeOutgoingMessage("Apply", [reply])).quotes[0];
  assert.equal(restored.id, "parsed:0", "a restored chip carries a draft id");
  composer.addQuote(restored);
  assert.equal(composer.quotes.length, 1, "the same source, label and text is not attached twice");

  composer.addQuote(quoteChipFromDelegationRun({ id: "d1", label: "codex #1", result: "Plan body" }));
  assert.equal(composer.quotes.length, 2, "a different source with the same text stays distinct");
  assert.deepEqual(composer.quotes.map((q) => q.id), [reply.id, "run:d1"]);
});

test("Quote Chip detection reuses the shared header literal", () => {
  assert.equal(QUOTE_HEADER, "--- Quote · ");
  assert.equal(composeOutgoingMessage("Go", []).includes(QUOTE_HEADER), false);
  assert.equal(composeOutgoingMessage("Go", [quoteChipFromReply({ id: "a1", text: "Plan" })]).includes(QUOTE_HEADER), true);
  assert.equal(normalizeQuoteChip({ source: "Delegation Run", label: "codex #1", text: "  body  " }).text, "  body");
});

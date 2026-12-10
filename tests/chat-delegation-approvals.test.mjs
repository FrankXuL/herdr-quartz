import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { DelegationController, markDelegationPromoted } from "../mods/chat/delegation.js";
import { commandChips, fileTarget, latestActionLabel, searchChips, stepLabel } from "../mods/chat/tool-format.js";

const theme = {
  border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0",
  hover: "#eee", ansi1: "#f00", ansi2: "#0a0", accent: "#07c", blocked: "#e80", solid: "#111",
  solid_foreground: "#fff", raised: "#f4f4f4", input: "#ccc",
};

function permission({ id = "dlg-1", title = "Run this command?", message = "rg -n parser src" } = {}) {
  return {
    id,
    method: "permission",
    title,
    message,
    tool: { name: "Bash", title: "Bash rg -n parser src", detail: { type: "bash", command: "rg -n parser src" } },
    choices: [
      { id: "allow", label: "Allow once", kind: "allow" },
      { id: "always", label: "Always allow", kind: "allow_always", description: "rg in this folder" },
      { id: "deny", label: "Deny", kind: "deny", description: "Tell the agent why", reasonPrompt: "Why not?" },
    ],
  };
}

function warmHost({ address = "t-child" } = {}) {
  const host = {
    address, sent: [], answers: [], stops: 0, shuts: 0, closes: 0,
    async send(payload) { host.sent.push(payload); },
    async answer(payload) { host.answers.push(payload); },
    async stop() { host.stops++; },
    async shutdown() { host.shuts++; },
    close() { host.closes++; },
  };
  return host;
}

function controllerWith(host = warmHost(), extra = {}) {
  const started = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 100,
    startHost: async (session) => { started.push(session); return host; },
    ...extra,
  });
  return { controller, host, started };
}

// ---- inline approvals --------------------------------------------------------

test("a blocked permission request marks its Delegation Run card and answers over the host's dialog protocol", async () => {
  let update = null;
  const host = warmHost();
  const { controller } = controllerWith(host, {
    startHost: async ({ onUpdate }) => { update = onUpdate; return host; },
  });
  const run = await controller.dispatch({ provider: "codex", text: "Find the parser", images: [] });

  update({ dialog: permission() }, null);

  assert.deepEqual(run.dialog, {
    id: "dlg-1",
    title: "Run this command?",
    message: "rg -n parser src",
    choices: [
      { id: "allow", kind: "allow", label: "Allow once" },
      { id: "always", kind: "allow_always", label: "Always allow", description: "rg in this folder" },
      { id: "deny", kind: "deny", label: "Deny", description: "Tell the agent why" },
    ],
  }, "the card gets exactly the choices its host offered, so Allow / Deny map to real ids");
  assert.deepEqual(run.waiting, { id: "dlg-1", method: "permission", title: "Run this command?" });
  assert.deepEqual(controller.sessionState(run.sessionId).dialog, run.dialog);

  await controller.answer(run.sessionId, { choice: "allow" });
  assert.deepEqual(host.answers, [{ dialog: "dlg-1", choice: "allow" }], "the choice travels as the host's own dialog answer");

  update({ dialog: permission({ message: "Editing src/main.js" }) }, null);
  await controller.answer(run.sessionId, { choice: "deny", message: "  not that file  " });
  assert.deepEqual(host.answers.at(-1), { dialog: "dlg-1", choice: "deny", message: "not that file" },
    "a deny carries the typed reason to the host");

  update({ dialog: null }, null);
  assert.equal(run.dialog, null, "the host clearing its dialog unhighlights the card");
  assert.equal(run.waiting, null);
  assert.equal(controller.sessionState(run.sessionId).dialog, null);
});

test("only the running Delegation Run card of a Delegated Session waits for the answer", async () => {
  let update = null;
  const { controller } = controllerWith(warmHost(), {
    startHost: async ({ onUpdate }) => { update = onUpdate; return warmHost(); },
  });
  const first = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Two", images: [] });

  update({ dialog: permission() }, null);
  assert.deepEqual(second.dialog?.id, "dlg-1", "the newest run is the one the host is serving");
  assert.equal(first.dialog, null, "an older card of the same session stays a history card");

  controller.runs[1].status = "completed";
  const third = await controller.dispatch({ sessionId: first.sessionId, text: "Three", images: [] });
  update({ dialog: permission({ id: "dlg-2" }) }, null);
  assert.equal(third.dialog?.id, "dlg-2");
  assert.equal(first.dialog, null);
  assert.equal(controller.sessionState(first.sessionId).terminal, "t-child");
  assert.equal(controller.runs.filter((run) => run.dialog).length, 1, "at most one card carries the approval");
});

test("an approval the host never offered is refused, and one without a host is refused too", async () => {
  let update = null;
  const { controller } = controllerWith(warmHost());
  const run = await controller.dispatch({ provider: "codex", text: "Do it", images: [] });
  await assert.rejects(controller.answer(run.sessionId, { choice: "allow" }), /not waiting for approval/,
    "answering without a pending dialog is refused");

  const { controller: withDialog } = controllerWith(warmHost(), {
    startHost: async ({ onUpdate }) => { update = onUpdate; return warmHost(); },
  });
  const blocked = await withDialog.dispatch({ provider: "codex", text: "Do it", images: [] });
  update({ dialog: permission() }, null);
  await assert.rejects(withDialog.answer(blocked.sessionId, { choice: "later" }), /Unknown approval choice: later/);
  assert.deepEqual(withDialog.sessionState(blocked.sessionId).dialog.choices.map((choice) => choice.id), ["allow", "always", "deny"]);
});

test("a multi-question dialog points at Peek instead of rendering an inline approval", async () => {
  const host = warmHost();
  let update = null;
  const { controller } = controllerWith(host, {
    startHost: async ({ onUpdate }) => { update = onUpdate; return host; },
  });
  const run = await controller.dispatch({ provider: "codex", text: "Ship it", images: [] });

  update({ dialog: { id: "dlg-q", method: "questions", title: "Three things before I go" } }, null);
  assert.equal(run.dialog, null, "no inline Allow / Deny for a form the card cannot render");
  assert.deepEqual(run.waiting, { id: "dlg-q", method: "questions", title: "Three things before I go" });
  await assert.rejects(controller.answer(run.sessionId, { choice: "allow" }), /not waiting for approval/);
  assert.deepEqual(host.answers, []);
});

test("a run that ends while blocked drops its approval instead of sitting on Needs you", async () => {
  for (const status of ["completed", "stopped", "failed"]) {
    let update = null;
    const { controller } = controllerWith(warmHost(), {
      startHost: async ({ onUpdate }) => { update = onUpdate; return warmHost(); },
    });
    const run = await controller.dispatch({ provider: "codex", text: "Approve me", images: [] });
    update({ dialog: permission() }, null);
    update({ dialog: permission({ id: "dlg-2" }) }, null);
    assert.ok(run.dialog, "the card is blocked before the turn ends");

    update(status === "failed" ? { status, error: "the host died" } : { status }, null);

    assert.equal(run.status, status);
    assert.equal(run.dialog, null, `a ${status} run answers no permission`);
    assert.equal(run.waiting, null);
    assert.equal(controller.sessionState(run.sessionId).dialog, null, `a ${status} run leaves its session nothing to answer`);
    assert.equal(controller.sessionState(run.sessionId).waiting, null);
    await assert.rejects(controller.answer(run.sessionId, { choice: "allow" }), /not waiting for approval/);
  }
});

test("a queued follow-up never takes the running Delegation Run's approval", async () => {
  let update = null;
  const sent = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 100,
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        address: "t-child",
        async send(payload) { sent.push(payload); return payload.mode === "followUp" ? { disposition: "queued" } : {}; },
        async answer() {}, async stop() {}, close() {},
      };
    },
  });

  const running = await controller.dispatch({ provider: "codex", text: "Do the work", images: [] });
  const queued = await controller.dispatch({ sessionId: running.sessionId, text: "Then this", images: [], mode: "followUp" });
  assert.equal(running.status, "running");
  assert.equal(queued.status, "starting", "a queued follow-up waits for the turn in flight");

  update({ dialog: permission() }, null);
  assert.deepEqual(running.dialog?.id, "dlg-1", "the executing run is the one the host asks through");
  assert.equal(queued.dialog, null, "the queued run must not steal the approval");
  assert.equal(queued.waiting, null);
  await controller.answer(running.sessionId, { choice: "allow" });
  assert.deepEqual(sent.map((payload) => payload.mode), ["auto", "followUp"]);
});

test("a host that rewrites the same dialog's question and choices re-renders the card", async () => {
  let update = null;
  const notified = [];
  const signature = (run) => (run?.dialog ? `${run.dialog.title} / ${run.dialog.message} / ${run.dialog.choices.map((choice) => choice.id).join(",")}` : null);
  const { controller } = controllerWith(warmHost(), {
    startHost: async ({ onUpdate }) => { update = onUpdate; return warmHost(); },
    onChange: (runs) => notified.push(signature(runs[0])),
  });
  const run = await controller.dispatch({ provider: "codex", text: "Approve me", images: [] });

  update({ dialog: permission({ message: "rg -n parser src" }) }, null);
  const first = notified.at(-1);
  assert.equal(first, "Run this command? / rg -n parser src / allow,always,deny");
  assert.equal(run.dialog.message, "rg -n parser src");

  update({ dialog: permission({ title: "Run it in another folder?", message: "rg -n parser vendor" }) }, null);
  assert.equal(run.dialog.message, "rg -n parser vendor", "a same-id rewrite of the question reaches the card");
  assert.equal(run.dialog.title, "Run it in another folder?");
  assert.equal(controller.sessionState(run.sessionId).dialog.message, "rg -n parser vendor");
  assert.equal(notified.at(-1), "Run it in another folder? / rg -n parser vendor / allow,always,deny");
  assert.notEqual(notified.at(-1), first, "and the timeline re-renders with it");

  const narrowed = permission();
  narrowed.choices = [narrowed.choices[0]];
  update({ dialog: narrowed }, null);
  assert.deepEqual(run.dialog.choices.map((choice) => choice.id), ["allow"],
    "a same-id rewrite of the choices reaches the card too");
  assert.equal(notified.at(-1), "Run this command? / rg -n parser src / allow");
});

// ---- Peek and tuning ---------------------------------------------------------

test("Peek hands out the warm host's terminal, and the next Delegation Run stays on that host", async () => {
  const host = warmHost({ address: "t-codex-1" });
  const { controller, started } = controllerWith(host);
  const first = await controller.dispatch({ provider: "codex", text: "First", images: [] });

  assert.deepEqual(await controller.peek(first.sessionId), {
    chat: first.sessionId, provider: "codex", terminal: "t-codex-1",
  }, "the Peek dialog attaches to the very host that serves this Delegated Session");
  assert.equal(first.terminal, "t-codex-1");

  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Second", images: [] });
  assert.equal(started.length, 1, "a warm session is never restarted between runs");
  assert.equal(second.terminal, "t-codex-1", "and its tuning therefore still applies to later runs");

  await controller.closeSession(first.sessionId);
  assert.equal(await controller.peek(first.sessionId), null, "a closed session has no Peek to attach to");
  assert.equal(controller.sessionState(first.sessionId).terminal, null);
});

// ---- promotion and detachment ------------------------------------------------

test("Open as Tab promotes the session, keeps its cards, and detaches it from the parent Chat's close", async () => {
  const host = warmHost({ address: "t-codex-1" });
  const opened = [];
  const { controller } = controllerWith(host, { openTab: async (target) => { opened.push(target); } });
  const run = await controller.dispatch({ provider: "codex", text: "Grow up", images: [] });

  const promoted = await controller.promote(run.sessionId);
  assert.deepEqual(opened, [{ chat: run.sessionId, terminal: "t-codex-1", provider: "codex", label: "codex #1" }],
    "the card's Open as Tab opens the tab on the session's own warm terminal");
  assert.deepEqual(promoted, { ok: true, chat: run.sessionId, terminal: "t-codex-1", provider: "codex" });
  assert.equal(controller.sessionState(run.sessionId).promoted, true);
  assert.deepEqual(controller.openSessions(), [], "a promoted session leaves the @ target list");
  assert.equal((await controller.targets()).some((target) => target.kind === "session"), false);

  await controller.close();
  assert.equal(host.shuts, 0, "closing the parent Chat never ends a promoted Delegated Session");
  assert.equal(host.closes, 0, "nor even its client");
  assert.deepEqual(controller.runs.map(({ id }) => id), [run.id], "historical Delegation Run cards stay in the parent timeline");
});

test("the Peek dialog's own ↗ Open as tab marks the parent controller promoted", async () => {
  const host = warmHost({ address: "t-codex-9" });
  const { controller } = controllerWith(host);
  const run = await controller.dispatch({ provider: "codex", text: "Promote from Peek", images: [] });

  assert.equal(markDelegationPromoted(run.sessionId), true, "the Peek view finds the controller that owns the session");
  assert.equal(controller.sessionState(run.sessionId).promoted, true);
  assert.deepEqual(controller.openSessions(), []);
  await controller.close();
  assert.equal(host.shuts, 0, "the promoted tab outlives the Chat it was delegated from");

  assert.equal(markDelegationPromoted("s-unrelated"), false, "an unknown session has no controller to mark");
});

test("a promoted Delegated Session is closed by nobody but its own tab", async () => {
  const host = warmHost({ address: "t-codex-1" });
  const { controller } = controllerWith(host, { openTab: async () => {} });
  const run = await controller.dispatch({ provider: "codex", text: "Grow up", images: [] });
  await controller.promote(run.sessionId);

  assert.equal(await controller.closeSession(run.sessionId), false,
    "the card's Close must never end a Delegated Session that lives in its own tab");
  assert.equal(host.shuts, 0, "and never shuts its warm host down");
  assert.equal(host.closes, 0);
  assert.equal(controller.sessionState(run.sessionId).status, "open", "the promoted session stays usable from its tab");

  await controller.close();
  assert.equal(host.shuts, 0, "closing the parent Chat still leaves it alone");
});

test("a closed Delegated Session can no longer be marked promoted", async () => {
  const host = warmHost({ address: "t-codex-2" });
  const { controller } = controllerWith(host);

  const closed = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  assert.equal(await controller.closeSession(closed.sessionId), true);
  assert.equal(controller.markPromoted(closed.sessionId), false, "a closed session is nothing left to detach");
  assert.equal(markDelegationPromoted(closed.sessionId), false, "and the cross-view registry forgot it");
  assert.equal(controller.sessionState(closed.sessionId).promoted, false);

  // A new Delegated Session whose host never starts is retired the same way.
  const failed = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw new Error("no such agent"); },
  });
  await assert.rejects(failed.dispatch({ provider: "codex", text: "Two", images: [] }), /no such agent/);
  const ghost = failed.runs[0].sessionId;
  assert.equal(failed.sessionState(ghost).status, "closed", "a session without a reusable host is retired");
  assert.equal(markDelegationPromoted(ghost), false, "the registry forgot the ghost too");
});

test("a Delegated Session without a warm host is refused promotion instead of opening a dead tab", async () => {
  const opened = [];
  const { controller } = controllerWith(warmHost({ address: null }), { openTab: async (target) => { opened.push(target); } });
  const run = await controller.dispatch({ provider: "codex", text: "Not yet", images: [] });

  assert.deepEqual(await controller.promote(run.sessionId), { ok: false, reason: "starting" });
  assert.deepEqual(opened, [], "no tab opens onto a host that isn't listening");

  await controller.closeSession(run.sessionId);
  assert.deepEqual(await controller.promote(run.sessionId), { ok: false, reason: "closed" });
});

// ---- the timeline card -------------------------------------------------------

function fakeElement() {
  const node = { _children: [], _props: {} };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target) return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { target._children.push(value); return builder; };
      if (method === "children") return (values) => { target._children.push(...values); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "on_click") return (callback) => { target.onClick = callback; return builder; };
      if (method === "toJSON") return undefined;
      return (...args) => { target._props[method] = args; return builder; };
    },
  });
  return builder;
}

function allNodes(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const child of value) allNodes(child, out);
  } else {
    out.push(value);
    allNodes(value._children, out);
  }
  return out;
}

function allText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(allText).join(" ");
  if (!value || typeof value !== "object") return "";
  return [value._children, value._props?.child].map(allText).join(" ");
}

const cardsSource = await readFile(new URL("../mods/chat/cards.js", import.meta.url), "utf8");
const cardsModule = new Function(
  "div", "v_flex", "h_flex", "absTime", "alpha", "baseName", "count", "duration", "fileChip", "icon", "money",
  "plural", "relTime", "shortPath", "skillsOf", "spinner", "thumbnail", "typedText", "unwrapHc", "PROVIDER_NAMES",
  "providerIcon", "blocks", "copyButton", "diffView", "outputBox", "prose", "textDiff", "cardLive", "defaultOpen",
  "groupCards", "groupSummary", "SPACE", "QUOTE_HEADER", "parseQuotedMessage", "quoteChipLabel",
  "commandChips", "fileTarget", "latestActionLabel", "searchChips", "stepLabel",
  `${cardsSource.replace(/^import .+\n/gm, "").replace(/^export /gm, "")}\nreturn { row };`,
) (
  fakeElement, fakeElement, fakeElement, () => "", (color, amount) => `${color}/${amount}`, (s) => s, String, String, fakeElement,
  (name) => { const el = fakeElement(); el.child(`icon:${name}`); return el; }, String, (n, word) => `${n} ${word}`,
  String, String, () => [], () => {}, fakeElement, String, (s) => s, { codex: "Codex" },
  (provider) => { const el = fakeElement(); el.child(`provider-icon:${provider}`); return el; },
  () => fakeElement(), () => fakeElement(), () => fakeElement(), () => fakeElement(),
  (id, text) => { const el = fakeElement(); el.child(text); return el; }, () => fakeElement(),
  () => [], () => false, () => [], () => ({}), { slot: 20, slotGap: 4, card: 6, lineH: 22 },
  "--- Quote · ", (text) => ({ quotes: [], instruction: text }), () => "",
  commandChips, fileTarget, latestActionLabel, searchChips, stepLabel,
);

function render(run, context = {}) {
  return cardsModule.row({ id: run.id, kind: "delegation", run }, {
    t: theme, expanded: new Set(), mono: "mono", now: 1_000,
    toggle() {}, stopDelegation() {}, closeDelegation() {}, quoteDelegation() {}, ...context,
  });
}

test("a blocked Delegation Run card renders inline Allow / Deny that answer the host", () => {
  const answers = [];
  const cx = { stop_propagation() {} };
  const run = {
    id: "run-a", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Find the parser", status: "running",
    dialog: {
      id: "dlg-1", title: "Run this command?", message: "rg -n parser src",
      choices: [
        { id: "allow", kind: "allow", label: "Allow once" },
        { id: "deny", kind: "deny", label: "Deny", description: "Tell the agent why" },
      ],
    },
    waiting: { id: "dlg-1", method: "permission", title: "Run this command?" },
  };
  const element = render(run, {
    answerDelegation: (sessionId, choice, eventCx) => answers.push([sessionId, choice, eventCx]),
    peekDelegation() {},
  });
  const nodes = allNodes(element);
  const text = allText(element);

  assert.match(text, /Needs you/, "a blocked card says so instead of a generic status");
  assert.match(text, /Run this command\?/);
  assert.match(text, /rg -n parser src/);
  const allow = nodes.find((node) => node._id === "delegation-choice-run-a-allow");
  const deny = nodes.find((node) => node._id === "delegation-choice-run-a-deny");
  assert.ok(allow?.onClick, "the host's first choice renders as a clickable Allow");
  assert.ok(deny?.onClick);
  allow.onClick({}, cx);
  deny.onClick({}, cx);
  assert.deepEqual(answers, [["s-1", "allow", cx], ["s-1", "deny", cx]],
    "the clicked choice answers the Delegated Session that owns the host, not one run");
  assert.equal(nodes.some((node) => node._id === "delegation-peek-waiting-run-a"), false,
    "a permission request never needs Peek to answer it");
});

test("a card without a pending dialog shows no approval controls", () => {
  const run = { id: "run-b", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Done", status: "completed", result: "All set" };
  const nodes = allNodes(render(run));

  assert.equal(nodes.some((node) => typeof node._id === "string" && node._id.startsWith("delegation-choice-")), false);
  assert.equal(allText(render(run)).includes("Needs you"), false);
});

test("a complex question sends the card to Peek instead of asking inline", () => {
  const peeked = [];
  const cx = { stop_propagation() {} };
  const run = {
    id: "run-c", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Ship it", status: "running",
    waiting: { id: "dlg-q", method: "questions", title: "Three things before I go" },
  };
  const element = render(run, { peekDelegation: (sessionId, eventCx) => peeked.push([sessionId, eventCx]) });
  const nodes = allNodes(element);

  assert.match(allText(element), /Three things before I go/);
  assert.equal(nodes.some((node) => typeof node._id === "string" && node._id.startsWith("delegation-choice-")), false,
    "a question form is never flattened into the card");
  const answer = nodes.find((node) => node._id === "delegation-peek-waiting-run-c");
  assert.ok(answer?.onClick);
  answer.onClick({}, cx);
  assert.deepEqual(peeked, [["s-1", cx]]);
});

test("a card offers Peek and Open as Tab, and drops Open as Tab once promoted or cold", () => {
  const peeked = [];
  const promoted = [];
  const cx = { stop_propagation() {} };
  const run = { id: "run-d", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Inspect", status: "completed", result: "Notes", terminal: "t-child" };
  const context = (session) => ({
    delegationSession: () => session,
    peekDelegation: (sessionId, eventCx) => peeked.push([sessionId, eventCx]),
    promoteDelegation: (sessionId, eventCx) => promoted.push([sessionId, eventCx]),
  });

  const warm = allNodes(render(run, context({ promoted: false, terminal: "t-child" })));
  const peek = warm.find((node) => node._id === "delegation-peek-run-d");
  const tab = warm.find((node) => node._id === "delegation-tab-run-d");
  assert.ok(peek?.onClick, "every Delegation Run card can open its Delegated Session in Peek");
  assert.ok(tab?.onClick, "a warm Delegated Session can be promoted from its card");
  peek.onClick({}, cx);
  tab.onClick({}, cx);
  assert.deepEqual(peeked, [["s-1", cx]]);
  assert.deepEqual(promoted, [["s-1", cx]], "Open as Tab targets the Delegated Session, not one run");

  const inTab = allNodes(render(run, context({ promoted: true, terminal: "t-child" })));
  assert.equal(inTab.some((node) => node._id === "delegation-tab-run-d"), false, "an already promoted session offers no second tab");
  assert.equal(inTab.some((node) => node._id === "delegation-promoted-run-d"), true, "the card says the session lives in a tab now");
  assert.equal(inTab.some((node) => node._id === "delegation-close-run-d"), false,
    "and offers no Close that would end the tab it now lives in");
  assert.equal(warm.some((node) => node._id === "delegation-close-run-d"), true, "an unpromoted card still closes its session");

  const cold = allNodes(render(run, context({ promoted: false, terminal: null })));
  assert.equal(cold.some((node) => node._id === "delegation-tab-run-d"), false);
  assert.equal(cold.some((node) => node._id === "delegation-peek-run-d"), true, "Peek stays offered (it explains a cold session itself)");
});

// The card calls its actions as `c.<name>`; every one of them must exist on the
// context `ctx(t)` returns, or the button silently does nothing in the real view.
test("every Delegation Run card action is provided by the view's render context", async () => {
  const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  const body = mainSource.slice(mainSource.indexOf("  ctx(t) {"));
  const open = body.indexOf("return {");
  assert.ok(open > 0, "main.js must build the timeline's render context in ctx(t)");
  const close = body.indexOf("\n    };");
  const literal = body.slice(open + "return ".length, close + "\n    }".length);
  // The context is a plain object literal: evaluate it with a self that answers
  // every call, so its own keys are what we check (no source regex guessing).
  const self = new Proxy({}, { get: () => () => ({}) });
  const filled = new Proxy({}, { get: () => "#000" });
  const ctx = new Function("t", "monoFont", "alpha", "theme", `return ${literal};`)
    .call(self, filled, () => "mono", () => "#000", () => ({}));
  const used = new Set([...cardsSource.matchAll(/\bc\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]));

  assert.deepEqual([...used].filter((name) => !Object.hasOwn(ctx, name)).sort(), [],
    "a card action the timeline calls must exist on the context ctx(t) returns");
  for (const action of ["answerDelegation", "delegationSession", "peekDelegation", "promoteDelegation"]) {
    assert.equal(typeof ctx[action], "function", `the card's ${action} must be wired in ctx(t)`);
  }
});

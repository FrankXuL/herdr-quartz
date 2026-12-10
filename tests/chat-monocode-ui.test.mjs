import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { cardLive, defaultOpen, groupCards, groupSummary, latestAgentTool } from "../mods/chat/rows.js";
import { commandChips, fileTarget, latestActionLabel, searchChips } from "../mods/chat/tool-format.js";

// ── pure formatting ─────────────────────────────────────────────────────────

test("a chained shell command keeps only its real steps, short and de-duplicated", () => {
  const chain = "cd /repo && git status --short ; pwd | grep src | grep src ; echo done && npm run build --watch";
  const { chips, more, all } = commandChips(chain, 3);

  assert.deepEqual(all, ["git status", "grep src", "npm run build"], "cd/pwd/echo and duplicate greps are filtered");
  assert.deepEqual(chips, ["git status", "grep src", "npm run build"]);
  assert.equal(more, 0);
});

test("a chained shell command caps its chips and counts the rest", () => {
  const { chips, more } = commandChips("make a && make b && make c && make d", 3);
  assert.deepEqual(chips, ["make a", "make b", "make c"]);
  assert.equal(more, 1);
});

test("search patterns split into at most two capsules plus a remainder", () => {
  assert.deepEqual(searchChips({ query: "alpha|beta|gamma" }), { chips: ["alpha", "beta"], more: 1, all: ["alpha", "beta", "gamma"] });
  assert.deepEqual(searchChips({ query: "single" }), { chips: ["single"], more: 0, all: ["single"] });
  assert.deepEqual(searchChips({ path: "/repo/src/parser/parser.js" }), { chips: ["parser.js"], more: 0, all: ["parser.js"] });
});

test("a file tool reduces to a verb, its path and its diff counts", () => {
  assert.deepEqual(fileTarget({ type: "read", path: "/repo/a.ts" }), { verb: "Read", path: "/repo/a.ts", added: null, removed: null });
  assert.deepEqual(fileTarget({ type: "edit", path: "/repo/b.ts", added: 4, removed: 2 }), { verb: "Edit", path: "/repo/b.ts", added: 4, removed: 2 });
  assert.equal(fileTarget({ type: "bash", command: "ls" }), null);
  assert.equal(latestActionLabel({ title: "Read" }, { type: "read", path: "/repo/src/a.ts" }), "Read a.ts");
});

test("a group's dominant kind follows what it did most", () => {
  const tool = (id, type, extra = {}) => ({ id, kind: "tool", ts: 1, status: "done", detail: { type, ...extra } });
  assert.equal(groupSummary([tool("a", "bash"), tool("b", "bash"), tool("c", "read")]).dominant, "bash");
  assert.equal(groupSummary([tool("a", "search"), tool("b", "agent"), tool("c", "agent")]).dominant, "agent");
  assert.equal(groupSummary([tool("a", "edit"), tool("b", "write")]).dominant, "edit");
  assert.equal(groupSummary([{ id: "t", kind: "thinking", ts: 1, text: "planning" }]).dominant, "thinking");
  assert.equal(groupSummary([{ id: "t", kind: "thinking", ts: 1 }]).dominant, "generic", "an empty thought never dominates");
});

// ── rendering harness ──────────────────────────────────────────────────────

function fakeElement() {
  const node = { _children: [], _props: {}, _id: null, onClick: null, onHover: null };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target) return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { target._children.push(value); return builder; };
      if (method === "children") return (values) => { target._children.push(...(values ?? []).filter(Boolean)); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "on_click") return (callback) => { target.onClick = callback; return builder; };
      if (method === "on_hover") return (callback) => { target.onHover = callback; return builder; };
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

const theme = {
  border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee", working: "#0a0",
  ansi1: "#f00", ansi2: "#0a0", blocked: "#aa0", accent: "#00f", background: "#fafafa", raised: "#f4f4f4",
  solid: "#111", solid_foreground: "#fff", input: "#ccc",
};

const cardsSource = await readFile(new URL("../mods/chat/cards.js", import.meta.url), "utf8");
const icon = (name, size) => { const el = fakeElement(); el.child(`icon:${name}`); el._props.iconSize = [size]; return el; };
const spinner = (size) => { const el = fakeElement(); el.child(`spinner:${size}`); return el; };
const cards = new Function(
  "div", "v_flex", "h_flex", "absTime", "alpha", "baseName", "count", "duration", "fileChip", "icon", "money",
  "plural", "relTime", "shortPath", "skillsOf", "spinner", "thumbnail", "typedText", "unwrapHc", "PROVIDER_NAMES",
  "providerIcon", "blocks", "copyButton", "diffView", "outputBox", "prose", "textDiff", "cardLive", "defaultOpen",
  "groupCards", "groupSummary", "latestAgentTool", "SPACE", "QUOTE_HEADER", "parseQuotedMessage", "quoteChipLabel",
  "commandChips", "fileTarget", "latestActionLabel", "searchChips", "stepLabel",
  `${cardsSource.replace(/^import .+\n/gm, "").replace(/^export /gm, "")}\nreturn { row };`,
)(
  fakeElement, fakeElement, fakeElement, () => "", (color, amount) => `${color}@${amount}`, (s) => s, String, String, fakeElement,
  icon, String, (n, word) => `${n} ${word}`, String, (p) => p, () => [], spinner, fakeElement, String, String, { codex: "Codex" },
  (provider) => { const el = fakeElement(); el.child(`provider-icon:${provider}`); return el; },
  (it) => { const el = fakeElement(); el.child(it.text ?? ""); return el; },
  () => fakeElement(),
  () => fakeElement(),
  (id, lines) => { const el = fakeElement(); el.child((lines ?? []).map((line) => line.map((span) => span.text).join("")).join("\n")); return el; },
  (id, text) => { const el = fakeElement(); el.child(text); return el; },
  (id, text) => { const el = fakeElement(); el.child(text); return el; },
  cardLive, defaultOpen, groupCards, groupSummary, latestAgentTool, { slot: 20, slotGap: 4, card: 6, lineH: 22 },
  "--- Quote · ", (text) => ({ quotes: [], instruction: text }), () => "",
  commandChips, fileTarget, latestActionLabel, searchChips, (step) => step,
);

const context = (extra = {}) => ({
  t: theme, mono: "mono", expanded: new Set(), full: new Map(), children: new Map(), colW: 620, now: 5_000, cwd: "/repo",
  hover: null, groupOpen: () => true, groupAnim: () => null, groupMeasured() {}, toggle() {},
  groupScroll: () => null, groupWheel() {}, agentStepsScroll: () => null, agentStepsWheel() {},
  openFile() {}, modelName: (m) => String(m), showCost: true, ...extra,
});

const toolItem = (id, detail, extra = {}) => ({ id, kind: "tool", ts: 1_000, name: detail.tool ?? detail.type, title: id, status: "done", detail, ...extra });

// ── PhaseTile ──────────────────────────────────────────────────────────────

const tile = (row, c) => allNodes(cards.row({ id: `g-${row[0].id}`, kind: "group", items: row }, c))
  .find((node) => node._id === `phase-tile-g-${row[0].id}`);

test("a phase tile wears its dominant glyph, a spinner while running, and the fold chevron on hover or open", () => {
  const done = [toolItem("b1", { type: "bash", command: "ls" }), toolItem("b2", { type: "bash", command: "cat x" })];

  assert.match(allText(tile(done, context({ groupOpen: () => false }))), /icon:terminal/, "a settled phase shows its semantic glyph");
  assert.match(allText(tile(done, context({ groupHovered: () => true, groupOpen: () => false }))), /icon:chevron-right/,
    "hovering a closed phase lends it the expand chevron");
  assert.match(allText(tile(done, context({ groupOpen: () => true }))), /icon:chevron-down/,
    "an open phase wears the collapse chevron");

  const running = [toolItem("r1", { type: "bash", command: "sleep 9" }, { status: "running" })];
  assert.match(allText(tile(running, context())), /spinner:/, "a running phase tile spins instead of faking a glyph");
});

// ── tool rows ──────────────────────────────────────────────────────────────

const toolHead = (el, id) => allNodes(el).find((node) => node._id === `tool-${id}`);

test("a settled tool is a compact borderless row with no trophy, and a click still opens its detail", () => {
  const item = toolItem("bash-1", { type: "bash", command: "npm test", exitCode: 0 }, { output: "passed 42" });
  const head = toolHead(cards.row({ id: item.id, kind: "item", item }, context()), item.id);
  const wrapper = allNodes(cards.row({ id: item.id, kind: "item", item }, context()))
    .find((node) => node._children?.some((child) => child?._id === `tool-${item.id}`));

  assert.deepEqual(head._props.h, [24], "tool rows are 24 px, not 34 px cards");
  assert.equal(head._props.border_1, undefined, "the row itself carries no frame");
  assert.doesNotMatch(allText(head), /icon:check/, "a settled tool keeps no green trophy");
  assert.match(allText(head), /npm test/, "the command shows as a chip");
  assert.equal(wrapper._props.border_1, undefined, "the wrapper is not a bordered card");

  const collapsed = allText(cards.row({ id: item.id, kind: "item", item }, context()));
  const expanded = allText(cards.row({ id: item.id, kind: "item", item }, context({ expanded: new Set([item.id]) })));
  assert.doesNotMatch(collapsed, /passed 42/, "a settled body stays folded");
  assert.match(expanded, /passed 42/, "a click opens the full output");
  const well = allNodes(cards.row({ id: item.id, kind: "item", item }, context({ expanded: new Set([item.id]) })))
    .find((node) => node._props?.bg?.[0] === theme.surface && node._props?.border_1);
  assert.ok(well, "the opened detail sits in a light tinted well, not another thick frame");
});

test("only running, failed and declined tools keep a status mark", () => {
  const running = toolHead(cards.row({ id: "run", kind: "item", item: toolItem("run", { type: "read", path: "/repo/a.ts" }, { status: "running" }) }, context()), "run");
  assert.match(allText(running), /spinner:/);

  const failed = toolHead(cards.row({ id: "bad", kind: "item", item: toolItem("bad", { type: "bash", command: "make" }, { status: "error" }) }, context()), "bad");
  assert.match(allText(failed), /icon:x/);

  const declined = toolHead(cards.row({ id: "no", kind: "item", item: toolItem("no", { type: "bash", command: "rm -rf /" }, { status: "declined" }) }, context()), "no");
  assert.match(allText(declined), /icon:ban/);
});

test("search and file tools read as capsules with a clickable path", () => {
  const search = cards.row({ id: "s", kind: "item", item: toolItem("s", { type: "search", tool: "grep", query: "alpha|beta|gamma" }) }, context());
  const searchText = allText(search);
  assert.match(searchText, /alpha/);
  assert.match(searchText, /beta/);
  assert.match(searchText, /\+1/, "the third pattern folds into a count");
  assert.doesNotMatch(searchText, /gamma/);
  assert.ok(allNodes(search).some((node) => node._props?.h?.[0] === 22), "capsules are 22 px tall");

  const read = cards.row({ id: "r", kind: "item", item: toolItem("r", { type: "read", path: "/repo/src/parser.js", offset: 12 }) }, context());
  assert.match(allText(read), /Read/);
  assert.match(allText(read), /\/repo\/src\/parser\.js/);
  assert.match(allText(read), /:12/, "the line suffix survives");
  assert.ok(allNodes(read).find((node) => node._id === "path-r")?.onClick, "the path capsule still opens the editor");
});

test("a file title that already carries a line range does not repeat the line suffix", () => {
  const item = toolItem("r2", { type: "read", path: "/repo/src/a.js", offset: 12 }, { title: "Read /repo/src/a.js:12-40" });
  const text = allText(cards.row({ id: item.id, kind: "item", item }, context()));

  assert.match(text, /:12-40/, "the title's own range still shows");
  assert.doesNotMatch(text, /a\.js:12\b/, "the capsule does not append a second line number");
});

// ── agent card ──────────────────────────────────────────────────────────────

test("an agent card removes the nested frames and separates its steps from its conclusion", () => {
  const agent = toolItem("agent-1", { type: "agent", description: "Inspect the parser" }, { status: "done", durationMs: 1_200 });
  const children = new Map([[agent.id, [
    { id: "step-1", kind: "tool", status: "done", detail: { type: "bash", command: "npm test" }, title: "Run tests" },
    { id: "step-2", kind: "tool", status: "done", detail: { type: "read", path: "/repo/src/parser.js" }, title: "Read parser.js" },
    { id: "final-1", kind: "assistant", text: "The parser is fine." },
  ]]]);
  const el = cards.row({ id: agent.id, kind: "item", item: agent }, context({ children, expanded: new Set([`kids:${agent.id}`]) }));
  const head = allNodes(el).find((node) => node._id === `agent-${agent.id}`);
  const steps = allNodes(el).find((node) => node._id === `agent-steps-${agent.id}`);

  assert.ok(head, "the agent card keeps its header");
  assert.doesNotMatch(allText(head), /\bAgent\b/, "the redundant fixed 'Agent' label is gone");
  assert.equal(head._props.tooltip?.[0], "Inspect the parser", "the header carries the task brief");
  assert.match(allText(head), /Read parser\.js/, "the subrow shows the latest semantic action");
  assert.ok(steps, "the steps keep their measurable id");
  assert.doesNotMatch(allText(steps), /The parser is fine\./, "the final reply is not mixed into the steps");
  assert.match(allText(el), /Conclusion/);
  assert.match(allText(el), /The parser is fine\./);
  const wrapper = allNodes(el).find((node) => node._children?.some((child) => child?._id === `agent-${agent.id}`));
  assert.deepEqual(wrapper._props.rounded, [8], "the agent card is one light surface, not a thick nested frame");
  assert.equal(steps._props.border_t_1, undefined, "the step flow is not a second bordered block");
});

test("an agent conclusion is only the settled tail reply, never a mid-step or running one", () => {
  const settled = toolItem("agent-mid", { type: "agent", description: "Review" }, { status: "done" });
  const midChildren = new Map([[settled.id, [
    { id: "m1", kind: "tool", status: "done", detail: { type: "bash", command: "make" }, title: "Build" },
    { id: "m2", kind: "assistant", text: "Working on the second half." },
    { id: "m3", kind: "tool", status: "done", detail: { type: "read", path: "/repo/x.js" }, title: "Read x" },
  ]]]);
  const mid = allText(cards.row({ id: settled.id, kind: "item", item: settled },
    context({ children: midChildren, expanded: new Set([`kids:${settled.id}`]) })));
  assert.doesNotMatch(mid, /Conclusion/, "a note followed by more tools stays in the step flow");
  assert.match(mid, /Working on the second half\./, "the mid-step note is still shown in place");

  const running = toolItem("agent-run", { type: "agent", description: "Review" }, { status: "running" });
  const runChildren = new Map([[running.id, [
    { id: "r1", kind: "tool", status: "done", detail: { type: "bash", command: "make" }, title: "Build" },
    { id: "r2", kind: "assistant", text: "Still going." },
  ]]]);
  const active = allText(cards.row({ id: running.id, kind: "item", item: running },
    context({ children: runChildren, expanded: new Set([`kids:${running.id}`]) })));
  assert.doesNotMatch(active, /Conclusion/, "a running agent's reply is never a conclusion yet");
  assert.match(active, /Still going\./);
});

// ── live window ────────────────────────────────────────────────────────────

const scrollHandle = (y, content = 600, viewport = 260) => ({
  offset: () => ({ y }), content_size: () => ({ height: content }), viewport_size: () => ({ height: viewport }),
  scroll_to_item() {}, release() { return true; },
});

test("a live scroll window fades only the edges that still have content behind them", () => {
  const items = Array.from({ length: 20 }, (_, i) => toolItem(`live-${i}`, { type: "bash", command: `cmd ${i}` }, { status: "running" }));
  const render = (y, fade = true) => {
    const handle = scrollHandle(y);
    const c = context({
      groupOpen: () => true, groupScroll: () => handle,
      fade: fade ? () => fakeElement() : undefined,
      expanded: new Set(),
    });
    return allNodes(cards.row({ id: "g-live", kind: "group", items }, c));
  };

  const middle = render(120);
  assert.ok(middle.some((node) => node._id === "grp-g-live-fade-top"), "content above shows a top fade");
  assert.ok(middle.some((node) => node._id === "grp-g-live-fade-bottom"), "content below shows a bottom fade");

  const top = render(0);
  assert.equal(top.some((node) => node._id === "grp-g-live-fade-top"), false, "at the top there is nothing to fade above");
  assert.ok(top.some((node) => node._id === "grp-g-live-fade-bottom"));

  const bottom = render(340);
  assert.ok(bottom.some((node) => node._id === "grp-g-live-fade-top"));
  assert.equal(bottom.some((node) => node._id === "grp-g-live-fade-bottom"), false, "at the bottom there is nothing to fade below");

  assert.equal(render(120, false).some((node) => /-fade-/.test(node._id ?? "")), false,
    "a view without the gradient helper still renders the body");
});

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`${name} must be a complete function`);
}

function extractMethod(source, name) {
  const start = source.indexOf(`  ${name}(`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`${name} must be a complete method`);
}

test("a live window only takes the wheel while it has room, else it passes the gesture outside", () => {
  const isAtBottom = new Function(`${extractFunction(mainSource, "scrollAtBottom")}; return scrollAtBottom;`)();
  const Wheel = new Function("scrollAtBottom", `return class {\n${extractMethod(mainSource, "scrollWheel")}\n};`)(isAtBottom);
  const chat = new Wheel();
  const map = new Map();
  map.set("phase", { handle: scrollHandle(0), follow: true, count: 0 });
  let stopped = 0;
  const cx = { stop_propagation() { stopped++; }, notify() {} };

  assert.equal(chat.scrollWheel(map, "phase", { delta: { y: 20 } }, cx), false, "top edge: nothing to consume");
  assert.equal(stopped, 0, "top edge passes through to the outer timeline");

  map.get("phase").handle = scrollHandle(120);
  assert.equal(chat.scrollWheel(map, "phase", { delta: { y: 20 } }, cx), true);
  assert.equal(stopped, 1);
  assert.equal(map.get("phase").follow, false, "scrolling up with room pauses tail following");

  map.get("phase").handle = scrollHandle(340);
  assert.equal(chat.scrollWheel(map, "phase", { delta: { y: -20 } }, cx), false, "bottom edge passes through");
  assert.equal(map.get("phase").follow, true, "reaching the bottom resumes tail following");
});

// ── milestones and the Tasks panel ─────────────────────────────────────────

test("a compaction notice is a quiet milestone row of its own", () => {
  const item = { id: "compact", kind: "notice", source: "compaction", level: "info", text: "Context compacted" };
  const el = cards.row({ id: "compact", kind: "item", item }, context());
  const node = allNodes(el).find((entry) => entry._id === "notice-compact");

  assert.ok(node, "the compaction milestone has its own row id");
  assert.deepEqual(node._props.h, [24]);
  assert.match(allText(el), /Context compacted/);
});

test("the Tasks panel owns a capsule progress and a bounded step well", () => {
  const plan = {
    id: "plan-1", kind: "plan", explanation: "Ship it",
    steps: [
      { text: "Read the spec", status: "completed" },
      { text: "Write the code", status: "completed" },
      { text: "Run the tests", status: "in_progress" },
    ],
  };
  const el = cards.row({ id: plan.id, kind: "item", item: plan }, context());

  assert.match(allText(el), /Tasks/);
  assert.match(allText(el), /2\/3/, "the capsule shows done over total");
  const well = allNodes(el).find((node) => node._props?.max_h?.[0] === 320);
  assert.ok(well, "long plans scroll inside their own 320 px well");
  assert.match(allText(el), /Run the tests/);
});

test("scroll handles for active and settled expanded containers are synced outside render and never created in trackedScroll", () => {
  const extract = (name) => extractMethod(mainSource, name);
  const isAtBottom = new Function(`${extractFunction(mainSource, "scrollAtBottom")}; return scrollAtBottom;`)();
  let inRender = false;
  let created = 0;
  let released = 0;
  const fakeScroll = {
    new() {
      if (inRender) throw new Error("ScrollHandle.new() cannot run during render");
      created += 1;
      const handle = {
        scrolledTo: [],
        offset: () => ({ y: 0 }),
        content_size: () => ({ height: 600 }),
        viewport_size: () => ({ height: 260 }),
        scroll_to_item(index) { handle.scrolledTo.push(index); },
        release() { released += 1; return true; },
      };
      return handle;
    },
  };
  const Host = new Function(
    "ScrollHandle", "scrollAtBottom", "defaultOpen",
    `return class {\n${extract("trackedScroll")}\n${extract("scrollWheel")}\n${extract("pruneScrolls")}\n${extract("syncAgentScrolls")}\n};`,
  )(fakeScroll, isAtBottom, defaultOpen);
  const host = new Host();
  host.groups = new Map([["g-work", true]]);
  host.expanded = new Set(["kids:agent-run", "t-run"]);
  host.groupScrolls = new Map();
  host.agentStepsScrolls = new Map();
  host.toolBodyScrolls = new Map();
  const runningTool = toolItem("t-run", { type: "bash", command: "make" }, { status: "running" });
  const runningAgent = toolItem("agent-run", { type: "agent", description: "Search" }, { status: "running" });
  let rows = [
    { id: "g-work", kind: "group", items: [runningTool] },
    { id: "g-agents", kind: "group", agentPhase: true, items: [runningAgent] },
  ];
  host.store = { items: [runningTool, runningAgent] };
  host.chatRows = () => rows;

  host.syncAgentScrolls();
  assert.equal(created, 4, "non-render sync allocates handles for active group, agent phase, expanded agent steps, and expanded tool body");
  assert.equal(host.groupScrolls.get("g-work").active, true);
  assert.equal(host.groupScrolls.get("g-work").follow, true);
  assert.equal(host.toolBodyScrolls.get("t-run").active, false);
  assert.equal(host.toolBodyScrolls.get("t-run").follow, false);

  inRender = true;
  const workHandle = host.trackedScroll(host.groupScrolls, "g-work", 2);
  assert.deepEqual(workHandle.scrolledTo, [1], "active group follows its tail");
  assert.ok(host.trackedScroll(host.groupScrolls, "g-agents", 1));
  assert.ok(host.trackedScroll(host.agentStepsScrolls, "agent-run", 1));
  const toolHandle = host.trackedScroll(host.toolBodyScrolls, "t-run", 0);
  assert.deepEqual(toolHandle.scrolledTo, [], "tool body never auto-scrolls");
  assert.equal(host.trackedScroll(host.groupScrolls, "missing-group", 1), null, "missing handle returns null instead of calling ScrollHandle.new()");
  assert.equal(created, 4);
  inRender = false;

  runningTool.status = "done";
  runningAgent.status = "done";
  host.syncAgentScrolls();
  assert.equal(released, 0, "handles stay alive after settling while still expanded");
  assert.equal(host.groupScrolls.get("g-work").active, false);
  assert.equal(host.groupScrolls.get("g-work").follow, false);
  assert.equal(host.agentStepsScrolls.get("agent-run").active, false);
  assert.equal(host.agentStepsScrolls.get("agent-run").follow, false);

  inRender = true;
  host.trackedScroll(host.groupScrolls, "g-work", 3);
  host.trackedScroll(host.agentStepsScrolls, "agent-run", 3);
  assert.deepEqual(workHandle.scrolledTo, [1], "settled group stops auto-jumping to tail");
  inRender = false;

  // Settled wheel reaches bottom -> does not re-enable tail follow.
  host.groupScrolls.get("g-work").handle.offset = () => ({ y: 340 });
  host.scrollWheel(host.groupScrolls, "g-work", { delta: { y: -20 } }, { stop_propagation() {}, notify() {} });
  assert.equal(host.groupScrolls.get("g-work").follow, false);

  host.groups.set("g-work", false);
  host.expanded.delete("kids:agent-run");
  host.expanded.delete("t-run");
  rows = [{ id: "g-work", kind: "group", items: [runningTool] }];
  host.syncAgentScrolls();
  assert.equal(released, 4, "closing or collapsing releases all handles outside render");
  assert.equal(host.groupScrolls.size, 0);
  assert.equal(host.agentStepsScrolls.size, 0);
  assert.equal(host.toolBodyScrolls.size, 0);

  const renderBody = extract("renderChat");
  assert.equal(renderBody.includes("pruneAgentScrolls"), false, "renderChat must not prune or mutate scroll handles");
  assert.equal(renderBody.includes("syncAgentScrolls"), false, "renderChat must not sync scroll handles during render");
});

test("settled expanded groups, agent cards, and tool details stay bounded with scrollbars", () => {
  const items = Array.from({ length: 12 }, (_, i) => toolItem(`done-${i}`, { type: "bash", command: `cmd ${i}` }, { status: "done", output: "out" }));
  const groupHandle = scrollHandle(100);
  const groupEl = cards.row({ id: "g-done", kind: "group", items }, context({
    groupOpen: () => true,
    groupScroll: () => groupHandle,
    fade: () => fakeElement(),
  }));
  const groupNodes = allNodes(groupEl);
  const groupScroller = groupNodes.find((node) => node._id === "grp-cards-g-done");
  const groupWrapper = groupNodes.find((node) => node._children?.includes(groupScroller));
  assert.equal(groupScroller._props.max_h?.[0], 260, "settled expanded work group stays capped at 260 px");
  assert.ok("overflow_y_scrollbar" in groupScroller._props, "settled work group exposes a scrollbar");
  assert.equal("on_scroll_wheel" in groupScroller._props, false, "scrollable container keeps GPUI native wheel path clear");
  assert.ok("on_scroll_wheel" in groupWrapper._props, "parent wrapper catches boundary wheel pass-through");
  assert.ok(groupScroller._children.every((child) => "flex_none" in child._props), "items inside bounded flex column cannot shrink");
  assert.deepEqual(groupScroller._props.track_scroll, [groupHandle]);
  assert.ok(groupNodes.some((node) => node._id === "grp-g-done-fade-top"));

  const agent = toolItem("agent-settled", { type: "agent", description: "Audit" }, { status: "done" });
  const stepHandle = scrollHandle(0);
  const children = new Map([[agent.id, [
    { id: "s1", kind: "tool", status: "done", detail: { type: "bash", command: "ls" }, title: "List" },
    { id: "s-final", kind: "assistant", text: "Finished clean." },
  ]]]);
  const agentEl = cards.row({ id: agent.id, kind: "item", item: agent }, context({
    children,
    expanded: new Set([`kids:${agent.id}`]),
    agentStepsScroll: () => stepHandle,
  }));
  const agentNodes = allNodes(agentEl);
  const stepsScroller = agentNodes.find((node) => node._id === `agent-steps-${agent.id}`);
  const stepsWrapper = agentNodes.find((node) => node._children?.includes(stepsScroller));
  assert.equal(stepsScroller._props.max_h?.[0], 260, "settled expanded agent steps stay capped at 260 px");
  assert.ok("overflow_y_scrollbar" in stepsScroller._props);
  assert.equal("on_scroll_wheel" in stepsScroller._props, false);
  assert.ok("on_scroll_wheel" in stepsWrapper._props);
  assert.deepEqual(stepsScroller._props.track_scroll, [stepHandle]);
  assert.doesNotMatch(allText(stepsScroller), /Finished clean\./, "conclusion remains outside the bounded step scroller");
  assert.match(allText(agentEl), /Conclusion/);

  const phaseEl = cards.row({ id: "ap-done", kind: "group", agentPhase: true, items: [agent] }, context({
    groupScroll: () => stepHandle,
  }));
  const phaseNodes = allNodes(phaseEl);
  const phaseScroller = phaseNodes.find((node) => node._id === "agent-phase-body-ap-done");
  const phaseWrapper = phaseNodes.find((node) => node._children?.includes(phaseScroller));
  assert.equal(phaseScroller._props.max_h?.[0], 260);
  assert.equal("on_scroll_wheel" in phaseScroller._props, false);
  assert.ok("on_scroll_wheel" in phaseWrapper._props);

  const detailItem = toolItem("bash-detail", { type: "bash", command: "cat log" }, { status: "done", output: "line\n".repeat(40) });
  const detailHandle = scrollHandle(0);
  const detailEl = cards.row({ id: detailItem.id, kind: "item", item: detailItem }, context({
    expanded: new Set([detailItem.id]),
    toolBodyScroll: () => detailHandle,
  }));
  const detailNodes = allNodes(detailEl);
  const detailBox = detailNodes.find((node) => node._id === `tool-body-${detailItem.id}`);
  const detailWrapper = detailNodes.find((node) => node._children?.includes(detailBox));
  assert.equal(detailBox._props.max_h?.[0], 320, "expanded tool detail stays capped at 320 px");
  assert.ok("overflow_y_scrollbar" in detailBox._props);
  assert.equal("on_scroll_wheel" in detailBox._props, false);
  assert.ok("on_scroll_wheel" in detailWrapper._props);
  assert.deepEqual(detailBox._props.track_scroll, [detailHandle]);
});

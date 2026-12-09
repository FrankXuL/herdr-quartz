import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function makeBuilder(kind, path = null) {
  const target = { kind, path, calls: [], childNodes: [] };
  let builder;
  builder = new Proxy(target, {
    get(node, property) {
      if (property === "then") return undefined;
      if (property === "child") {
        return (child) => {
          node.childNodes.push(child);
          return builder;
        };
      }
      if (property === "children") {
        return (children) => {
          node.childNodes.push(...children);
          return builder;
        };
      }
      if (property === "when") {
        return (condition, apply) => {
          if (condition) apply(builder);
          return builder;
        };
      }
      if (property in node) return node[property];
      if (typeof property === "symbol") return undefined;
      return (...args) => {
        node.calls.push({ method: property, args });
        return builder;
      };
    },
  });
  return builder;
}

function callArgs(node, method) {
  return node?.calls.find((call) => call.method === method)?.args;
}

function callValue(node, method) {
  return callArgs(node, method)?.[0];
}

function hasCall(node, method) {
  return Boolean(node?.calls.some((call) => call.method === method));
}

function walkNodes(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== "object" || !Array.isArray(node.childNodes)) return;
    out.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return out;
}

function activePill({
  provider = "claude",
  agent = provider || "claude",
  iconSpec = null,
  icons = [{ key: "claude", model: "Claude Sonnet", tint: "#d97757", focused: true }],
  isError = false,
  concurrentCount = 1,
} = {}) {
  return {
    route: { agent },
    desc: {
      provider,
      model: "Claude Sonnet",
      iconSpec,
      isError,
      isQuiet: false,
      stage: "working",
      agColor: "#25a98f",
      pillMetric: "42 t/s",
    },
    icons,
    concurrentCount,
    lingering: false,
  };
}

async function loadLiveRoutingClass() {
  let source = await readFile(new URL("../mods/usage-meter/live-routing.js", import.meta.url), "utf8");
  source = source.replace(/^import .*;\s*$/gm, "").replace(/^export\s+/gm, "");

  const pathBuilder = {
    move_to() { return this; },
    line_to() { return this; },
    close() { return this; },
    build() { return {}; },
  };
  const context = {
    div: () => makeBuilder("div"),
    svg: (path) => makeBuilder("svg", path),
    image: (path) => makeBuilder("image", path),
    h_flex: () => makeBuilder("h_flex"),
    v_flex: () => makeBuilder("v_flex"),
    PathBuilder: { fill: () => pathBuilder },
    Background: {
      linear_gradient: () => ({ color_space() { return this; } }),
    },
    herdr: { settings: () => ({ zoom: 1 }) },
    window: { paint_path: () => makeBuilder("paint_path") },
  };

  vm.runInNewContext(`${source}\nglobalThis.__LiveRouting = LiveRouting;`, context, {
    filename: "mods/usage-meter/live-routing.js",
  });
  return context.__LiveRouting;
}

function renderTrigger(LiveRouting, pill, options = {}) {
  const live = Object.create(LiveRouting.prototype);
  live.syncHerdrPanes = () => {};
  live.pickPillState = () => pill;
  const theme = {
    blocked: "#e5534b",
    working: "#d99b26",
    done: "#3fb950",
    selected: "#222222",
    chrome: "#111111",
    hover: "#333333",
    foreground: "#eeeeee",
    muted: "#999999",
    dim: "#777777",
    raised: "#292929",
  };
  return {
    tree: live.renderTopBarTrigger(theme, {
      placement: options.placement,
      open: Boolean(options.open),
      stop() {},
      onHover() {},
      onClick() {},
    }),
    theme,
  };
}

test("quartz layout places usage-meter at bottom-left of projects without context-monitor", async () => {
  const layout = JSON.parse(await readFile(new URL("../layouts/quartz.json", import.meta.url), "utf8"));
  assert.equal(findNode(layout, "context"), null);

  const projects = findNode(layout, "projects");
  const bottomBlock = projects?.children?.at(-1);
  assert.equal(bottomBlock?.id, "usage");
  assert.deepEqual(bottomBlock?.content, {
    mod: "usage-meter",
    props: { block: "usage", placement: "sidebar-bottom" },
  });
  assert.deepEqual(bottomBlock?.size, { px: 36 });

  const tabsRow = findNode(layout, "tabs-row");
  assert.equal(findNode(tabsRow, "usage"), null);
  assert.equal(findNode(tabsRow, "tabs")?.content?.mod, "wb-tabs");
});

test("usage-meter passes placement through and keeps the sidebar popup anchor", async () => {
  const [mainJs, usageJs] = await Promise.all([
    readFile(new URL("../mods/usage-meter/main.js", import.meta.url), "utf8"),
    readFile(new URL("../mods/usage-meter/usage.js", import.meta.url), "utf8"),
  ]);

  assert.match(mainJs, /if \(\(props\(\)\?\.placement \?\? "top-right"\) === "sidebar-bottom"\) return;/);
  assert.match(mainJs, /this\.usage\.render\(t, \{ placement \}\)/);
  assert.match(usageJs, /placement: opts\?\.placement/);
  assert.match(usageJs, /\.anchor\(sidebarBottom \? "bottom_left" : "top_right"\)/);
  assert.match(usageJs, /\[sidebarBottom \? "pb" : "pt"\]\(6\)/);
});

test("real usage trigger renders sidebar idle, active, error, and icon variants", async () => {
  const LiveRouting = await loadLiveRoutingClass();

  const { tree: idle, theme } = renderTrigger(LiveRouting, null, { placement: "sidebar-bottom" });
  assert.equal(callValue(idle, "id"), "panel-usage");
  assert.equal(callValue(idle, "bg"), theme.chrome);
  assert.equal(callValue(idle, "h"), 30);
  assert.equal(callArgs(idle, "w_full")?.length, 0);
  assert.equal(idle.childNodes[0].path, "mods/usage-meter/usage.svg");
  assert.equal(callValue(idle.childNodes[0], "text_color"), theme.muted);
  assert.ok(idle.childNodes[1].childNodes.includes("Usage"));
  assert.equal(callValue(idle.childNodes[1], "text_color"), theme.muted);
  assert.equal(idle.childNodes[2].path, "mods/chat/icons/chevron-up.svg");

  const { tree: openIdle } = renderTrigger(LiveRouting, null, {
    placement: "sidebar-bottom",
    open: true,
  });
  assert.equal(callValue(openIdle, "bg"), theme.selected);
  assert.equal(callValue(openIdle.childNodes[0], "text_color"), theme.foreground);
  assert.equal(callValue(openIdle.childNodes[1], "text_color"), theme.foreground);

  const multiPill = activePill({ provider: "", agent: "claude", concurrentCount: 3 });
  const { tree: multi } = renderTrigger(LiveRouting, multiPill, { placement: "sidebar-bottom" });
  const multiNodes = walkNodes(multi);
  const modelIcon = multiNodes.find((node) => node.kind === "image" && node.path === "icons/claude.svg");
  const shimmer = multiNodes.find((node) => callValue(node, "id") === "usage-pill-shimmer");
  const dot = multiNodes.find((node) => callValue(node, "id") === "usage-pill-dot");
  const modelLabel = multiNodes.find((node) => node.childNodes.includes(multiPill.desc.model));
  const metric = multiNodes.find((node) => node.childNodes.includes(multiPill.desc.pillMetric));
  const count = multiNodes.find((node) => callValue(node, "id") === "usage-pill-count");
  assert.ok(modelIcon, "Claude's full-color SVG renders as an image node");
  assert.ok(shimmer, "active sidebar row keeps glass shimmer motion");
  assert.equal(callValue(shimmer, "loop"), "left");
  assert.ok(dot, "active sidebar row keeps pulsing status dot");
  assert.equal(callValue(dot, "bg"), multiPill.desc.agColor);
  assert.equal(callValue(dot, "loop"), "opacity");
  assert.equal(hasCall(modelLabel, "flex_1"), true);
  assert.equal(callValue(metric, "text_color"), multiPill.desc.agColor);
  assert.equal(callValue(count, "bg"), "#25a98f29");
  assert.equal(callValue(count, "text_color"), multiPill.desc.agColor);
  assert.equal(callValue(count, "px"), 5);
  assert.equal(callValue(count, "h"), 16);

  const errorPill = activePill({ isError: true });
  const { tree: error } = renderTrigger(LiveRouting, errorPill, { placement: "sidebar-bottom" });
  const errorNodes = walkNodes(error);
  const errorDot = errorNodes.find((node) => callValue(node, "id") === "usage-pill-dot");
  const errorMetric = errorNodes.find((node) => node.childNodes.includes(errorPill.desc.pillMetric));
  assert.equal(callValue(errorDot, "bg"), theme.blocked);
  assert.equal(callValue(errorMetric, "text_color"), theme.blocked);
  assert.equal(errorNodes.some((node) => node.childNodes.includes("×1")), false);

  const pngPill = activePill({
    provider: "custom",
    iconSpec: { kind: "image", path: "mods/usage-meter/providers/custom.png" },
    icons: [],
  });
  const { tree: png } = renderTrigger(LiveRouting, pngPill, { placement: "sidebar-bottom" });
  const pngIcon = walkNodes(png).find(
    (node) => node.kind === "image" && node.path === "mods/usage-meter/providers/custom.png",
  );
  assert.ok(pngIcon);
  assert.equal(hasCall(pngIcon, "text_color"), false);

  const sidebarCalls = walkNodes(multi).flatMap((node) => node.calls.map((call) => call.method));
  assert.equal(sidebarCalls.includes("spring"), false);
  assert.equal(sidebarCalls.includes("border"), false);
  assert.equal(sidebarCalls.includes("border_t"), false);
  assert.equal(hasCall(multi, "overflow_hidden"), true);
  assert.equal(hasCall(multi, "relative"), true);

  const { tree: topbar } = renderTrigger(LiveRouting, null);
  assert.equal(callValue(topbar, "spring"), "width");
  const { tree: activeTopbar } = renderTrigger(LiveRouting, multiPill);
  assert.equal(callValue(activeTopbar, "spring"), "width");
  assert.equal(walkNodes(activeTopbar).some((node) => callValue(node, "id") === "usage-pill-shimmer"), true);
});

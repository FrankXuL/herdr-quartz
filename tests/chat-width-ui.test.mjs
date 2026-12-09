import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const lines = source.split("\n");

const constants = lines.filter((line) => line.startsWith("const COL_WIDTH_")).join("\n");
const marker = lines.indexOf("  // quartz-chat-width-ui");
assert.ok(marker >= 0, "the Chat width marker must be present in mods/chat/main.js");
const methodEnd = lines.indexOf("  ctx(t) {", marker);
assert.ok(methodEnd > marker, "the width methods block must precede ctx(t)");
const widthMethods = lines.slice(marker + 1, methodEnd).join("\n");
const columnReturn = lines.find((line) => line.includes(".max_w(this.columnMax())"));
const colWReturn = lines.find((line) => line.includes("return Math.max(0, this.columnMax() - 2 * this.pad())"));
const windowHookLines = lines.filter((line) => line.includes(".on_window_mouse_"));
assert.ok(constants && columnReturn && colWReturn, "the transcript and composer must share the adjusted width");

class FakeElement {
  constructor() {
    this.children = [];
    this.position = {};
  }

  id(value) { this.idValue = value; return this; }
  absolute() { return this; }
  top(value) { this.topValue = value; return this; }
  bottom(value) { this.bottomValue = value; return this; }
  left(value) { this.position.left = value; return this; }
  right(value) { this.position.right = value; return this; }
  w(value) { this.width = value; return this; }
  h(value) { this.height = value; return this; }
  w_full() { return this; }
  max_w(value) { this.maxWidth = value; return this; }
  px(value) { this.paddingX = value; return this; }
  flex() { return this; }
  items_center() { return this; }
  justify_center() { return this; }
  cursor_col_resize() { return this; }
  my_auto() { return this; }
  rounded() { return this; }
  bg(value) { this.background = value; return this; }
  child(value) { this.children.push(value); return this; }
  on_mouse_down(button, handler) { this.mouseDownButton = button; this.mouseDown = handler; return this; }
  on_hover(handler) { this.hover = handler; return this; }
  on_window_mouse_move(handler) { this.windowMove = handler; return this; }
  on_window_mouse_up(button, handler) { this.windowUpButton = button; this.windowUp = handler; return this; }
}

function createHarness({ initialWidth, initialZoom = 1, initialShared = {} } = {}) {
  const values = new Map(Object.entries(initialShared));
  const writes = [];
  let zoom = initialZoom;
  const cx = { notifications: 0, notify() { this.notifications++; } };
  const shared = (key) => values.get(key);
  const setShared = (key, value) => { values.set(key, value); writes.push([key, value]); return null; };
  const alpha = (color, opacity) => ({ color, opacity });
  const div = () => new FakeElement();

  const constantSource = `const COL_MAX = 800;\n${constants}`;
  const columnSource = `column(el) { ${columnReturn.trim()} }`;
  const colWSource = `colW() { ${colWReturn.trim()} }`;
  const Harness = new Function("shared", "setShared", "uiScale", "alpha", "div", `
    ${constantSource}
    return class WidthHarness {
      pad() { return this.width && this.width < 600 ? 12 : 24; }
      ${columnSource}
      ${colWSource}
      ${widthMethods}
    };
  `)(shared, setShared, () => zoom, alpha, div);

  const view = new Harness();
  view.width = initialWidth;
  const root = new FakeElement();
  assert.equal(windowHookLines.length, 2, "the root must passively observe window move and release events");
  const registerWindowHooks = new Function(`return function(root) {
    return root
      ${windowHookLines.map((line) => line.trim()).join("\n      ")};
  }`)();
  registerWindowHooks.call(view, root);

  return {
    view,
    root,
    cx,
    values,
    writes,
    setZoom(value) { zoom = value; },
    handles(theme = { muted: "muted" }) { return view.columnWidthHandles(theme); },
  };
}

test("both width handles adjust the same centered transcript/composer width and persist it", () => {
  const chat = createHarness({ initialWidth: 1200 });
  const [left, right] = chat.handles();
  assert.equal(chat.view.columnMax(), 800);
  assert.equal(chat.view.colW(), 752);
  assert.equal(chat.view.column(new FakeElement()).children[0].maxWidth, 800);
  assert.deepEqual([left.position.left, left.width], [216, 8]);
  assert.deepEqual([1200 - right.position.right - right.width, right.width], [976, 8]);

  const target = left.children[0];
  target.mouseDown({ button: "left", position: { x: 220 } }, chat.cx);
  chat.root.windowMove({ position: { x: 210 }, pressed_button: "left" }, chat.cx);
  assert.equal(chat.view.columnMax(), 820, "moving the left edge outward widens symmetrically by twice its delta");
  assert.equal(chat.view.column(new FakeElement()).children[0].maxWidth, 820);
  assert.deepEqual(chat.writes, [], "the preference is written when the drag ends");
  chat.root.windowUp({ button: "left" }, chat.cx);
  assert.deepEqual(chat.writes, [["herdr-chat.column-width", 820]]);

  const reopened = createHarness({ initialWidth: 1600, initialShared: Object.fromEntries(chat.values) });
  assert.equal(reopened.view.columnMax(), 820, "another chat restores the app-wide preference");
  const [, rightAgain] = reopened.handles();
  rightAgain.children[0].mouseDown({ button: "left", position: { x: 1190 } }, reopened.cx);
  reopened.setZoom(2);
  reopened.root.windowMove({ position: { x: 1200 }, pressed_button: "left" }, reopened.cx);
  assert.equal(reopened.view.columnMax(), 830, "the right edge uses zoom-normalized symmetric movement");
  reopened.root.windowUp({ button: "left" }, reopened.cx);
  assert.equal(reopened.values.get("herdr-chat.column-width"), 830);
});

test("gutter targets stay in existing padding and leave the right scrollbar edge clear", () => {
  const narrow = createHarness({ initialWidth: 500, initialShared: { "herdr-chat.column-width": 1000 } });
  const [left, right] = narrow.handles();
  assert.equal(narrow.view.columnMax(), 492, "the saved width clamps to leave the scrollbar rail");
  assert.deepEqual([left.position.left, left.width], [8, 8]);
  assert.deepEqual([500 - right.position.right - right.width, 500 - right.position.right], [484, 492]);
  assert.ok(left.position.left >= 4 && left.position.left + left.width <= 16, "left handle fits in the 12px padding");
  assert.ok(500 - right.position.right - right.width >= 484, "right handle stays out of transcript content");
  assert.equal(right.position.right, 8, "the right handle ends before the custom scrollbar thumb");

  const tiny = createHarness({ initialWidth: 20 });
  assert.deepEqual(tiny.handles(), [], "a pane too narrow for both gutters hides the handles");
});

test("no-op or clipped drags retain a wider saved preference; missing-button moves finish a real drag", () => {
  const clipped = createHarness({ initialWidth: 500, initialShared: { "herdr-chat.column-width": 1000 } });
  const [, right] = clipped.handles();
  right.children[0].mouseDown({ button: "left", position: { x: 492 } }, clipped.cx);
  clipped.root.windowUp({ button: "left" }, clipped.cx);
  assert.equal(clipped.values.get("herdr-chat.column-width"), 1000);
  assert.deepEqual(clipped.writes, []);

  const wideAgain = createHarness({ initialWidth: 1200, initialShared: Object.fromEntries(clipped.values) });
  assert.equal(wideAgain.view.columnMax(), 1000);

  const dragging = createHarness({ initialWidth: 1200, initialShared: { "herdr-chat.column-width": 800 } });
  const [left] = dragging.handles();
  left.children[0].mouseDown({ button: "left", position: { x: 100 } }, dragging.cx);
  dragging.root.windowMove({ position: { x: 90 }, pressed_button: "left" }, dragging.cx);
  assert.equal(dragging.view.columnMax(), 820);
  dragging.root.windowMove({ position: { x: 90 } }, dragging.cx);
  assert.equal(dragging.values.get("herdr-chat.column-width"), 820);
  assert.equal(dragging.view.columnWidthDrag, null);
});

test("window observers are inert during ordinary pointer movement and both render states include handles", () => {
  const chat = createHarness({ initialWidth: 900 });
  chat.root.windowMove({ position: { x: 400 }, pressed_button: "left" }, chat.cx);
  assert.equal(chat.cx.notifications, 0);
  assert.deepEqual(chat.writes, []);
  assert.equal(lines.filter((line) => line.includes(".children(this.columnWidthHandles(t))")).length, 2);
});

// The workbench's tool tabs, at the top of the tool panel: 文件 · Git choose what the
// panel shows. 会话 lives in the projects column with Herdr's own Agents view, and the
// panel toggle stays in the title bar, so this row only switches the panel's views.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, layout, run, checking, nextCommand } from "herdr";
import { findNode } from "./common.js";

const PANEL = "sidebar-panel";

const TOOLS = [
  { child: "view-explorer", label: "文件", tip: "Files (⌘⇧E)" },
  { child: "view-git", label: "Git", tip: "Git (⌘⇧G)" },
  { child: "view-history", label: "历史", tip: "历史 (⌘⇧H)" },
];

function showTool(child) {
  const sidebar = findNode(layout(), "sidebar");
  if (sidebar && !sidebar.hidden && sidebar.active === child) { run("layout.hide", { id: PANEL }); return; }
  run("layout.select", { stack: "sidebar", child });
  run("layout.show", { id: PANEL });
}

function togglePanel() {
  const panel = findNode(layout(), PANEL);
  run(panel && !panel.hidden ? "layout.hide" : "layout.show", { id: PANEL });
}

export default class Tools extends View {
  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "files") showTool("view-explorer");
        else if (c === "git") showTool("view-git");
        else if (c === "history") showTool("view-history");
        else if (c === "toggle-panel") togglePanel();
        cx.notify();
      }
    });
  }

  render() {
    const t = theme(), sidebar = findNode(layout(), "sidebar");
    const stop = (_e, cx) => cx.stop_propagation();
    const tab = (x) => {
      const on = sidebar && !sidebar.hidden && sidebar.active === x.child;
      return h_flex().id(`tool-${x.child}`).h(24).px(10).gap(5).flex_none().items_center().map((e) => e.rounded_full()).cursor_pointer()
        .text_size(12).when(on, (e) => e.bg(t.selected).text_color(t.foreground))
        .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tooltip(x.tip).on_mouse_down("left", stop).on_click(() => showTool(x.child))
        .child(div().child(x.label));
    };
    return h_flex().id("wb-tools").size_full().min_w(0).px(6).gap(4).items_center()
      .children(TOOLS.map(tab));
  }
}

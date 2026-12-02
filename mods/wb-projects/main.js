// The workbench's project rail: one row per Herdr Space, on screen beside the tool
// panel, so another project is one click away even with the tool panel collapsed.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, spaces, shared, home } from "herdr";
import { ROOTS } from "./common.js";

// The same tints the space switcher uses, so a space keeps its color in both places.
const TINTS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
// Projects often share a first letter, so each space gets a stable mark by its id:
// different shapes read apart at a glance where two "K" chips would not.
const MARKS = ["tree", "folder-open", "worktree", "history", "diff", "command"];
const pick = (list, seed) => list[[...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % list.length];
const tintOf = (s) => shared("space.colors")?.[s.id] ?? pick(TINTS, s.name);
const markOf = (s) => `mods/ide-explorer/icons/${pick(MARKS, s.id)}.svg`;

export default class Projects extends View {
  row(s, t, shared_name) {
    const root = shared(ROOTS)?.[s.id]?.path ?? s.folder ?? "";
    const tip = [s.name, root ? root.replace(home(), "~") : "no folder", `⌃${s.index}`, s.machine ?? "this Mac"].filter(Boolean).join("\n");
    return h_flex().id(`wb-space-${s.id}`).h(34).flex_none().px(8).gap(8).items_center().rounded(10).cursor_pointer()
      .when(s.active, (e) => e.bg(t.selected)).when(!s.active, (e) => e.hover((x) => x.bg(t.hover)))
      .tooltip(tip).on_click(() => { if (!s.active) run("space.select", { id: s.id }); })
      .child(div().size(20).flex_none().flex().items_center().justify_center().rounded(8).bg(t[tintOf(s)])
        .child(svg(markOf(s)).size(12).text_color(t.background)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.3).when(s.active, (e) => e.font_semibold()).child(s.name))
      // Two spaces can share a folder, and so a name: the number tells them apart.
      .when(shared_name, (e) => e.child(div().flex_none().px(4).rounded(7).bg(t.raised).text_size(9.5).text_color(t.muted).child(`#${s.index}`)))
      .when(Boolean(s.status) && s.status !== "idle", (e) => e.child(div().size(6).flex_none().rounded(3).bg(t[s.status])));
  }

  render() {
    const t = theme(), all = spaces();
    const names = new Map();
    for (const s of all) names.set(s.name, (names.get(s.name) ?? 0) + 1);
    return v_flex().id("wb-projects").size_full().min_h(0).bg(t.chrome).text_color(t.foreground)
      .child(h_flex().h(34).flex_none().pl(12).pr(6).gap(2).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child("PROJECTS"))
        .child(div().id("wb-projects-new").size(22).flex_none().flex().items_center().justify_center().rounded(8).text_color(t.dim).cursor_pointer()
          .hover((x) => x.bg(t.raised).text_color(t.foreground)).tooltip("New space from a folder (⌘N)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("wb-tabs.new_space"))
          .child(svg("mods/workspace-chrome/plus.svg").size(12))))
      .child(v_flex().id("wb-projects-list").flex_1().min_h(0).px(5).gap(2).overflow_y_scrollbar()
        .children(all.map((s) => this.row(s, t, names.get(s.name) > 1))))
      .when(!all.length, (e) => e.child(div().px(10).pb(10).text_size(11.5).text_color(t.dim).child("No space yet")));
  }
}

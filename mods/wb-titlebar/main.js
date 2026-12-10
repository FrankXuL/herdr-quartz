// The workbench title bar: the search field in the middle, the branch picker on the
// right. The tool tabs sit above the tab strip, in wb-tools. Drag to move the window.
import { View, div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, window, layout, settings, run, openOverlay, shared, setShared, exec, checking, nextCommand } from "herdr";
import { project, activeSpace, findNode, SCM, ACTIVE } from "./common.js";

const SEARCH = "wb.search.request";
const SEARCH_OVERLAY = "wb.search.overlay";
const BUTTON_H = 14, BUTTON_SPAN = 64;
let openingSearch = false;

// mod.open toggles, so opening the search first asks whether it is already up: if it is,
// the request alone switches the open popup's mode instead of closing it.
// Coalesce concurrent checks so rapid search commands can only issue one toggle.
function openSearch(mode, line, cx) {
  setShared(SEARCH, { mode, line, at: `${Date.now()}-${Math.random()}` });
  if (openingSearch) return;
  openingSearch = true;
  cx.spawn(async () => {
    try {
      const r = await exec("herdr-app", ["status"]).catch(() => null);
      if (r?.code !== 0) return;
      let status;
      try { status = JSON.parse(r.stdout ?? "{}"); } catch { return; }
      if (!Array.isArray(status?.overlays)) return;
      const overlayId = shared(SEARCH_OVERLAY) ?? "wb-search";
      const open = status.overlays.includes(overlayId);
      if (!open) run("mod.open", { name: "wb-search" });
    } finally {
      openingSearch = false;
    }
  });
}

export default class Titlebar extends View {
  init(_props, cx) {
    if (checking()) return;
    this.placeLights();
    cx.timer.after(300, () => this.placeLights());
    cx.timer.every(1000, () => this.placeLights());
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "search-files") openSearch("files", false, cx);
        else if (c === "search-content") openSearch("content", false, cx);
        else if (c === "search-line") openSearch("files", true, cx);
        else if (c === "search-live") openSearch("live", false, cx);
        else if (c === "search-archive") openSearch("archive", false, cx);
        cx.notify();
      }
    });
  }

  // macOS draws its window buttons at fixed screen points (the layout's traffic_lights)
  // while this bar scales with zoom, so keep them centered in the bar at every zoom.
  placeLights() {
    const w = window(), root = layout(), bar = findNode(root, "titlebar");
    if (w?.platform !== "macos" || !root || bar?.content?.mod !== "wb-titlebar") return;
    const zoom = settings()?.zoom ?? 1, x = root.traffic_lights?.[0] ?? 14;
    const y = Math.max(3, Math.round(((bar.size?.px ?? 40) * zoom - BUTTON_H) / 2));
    if (root.traffic_lights?.[1] !== y) run("layout.set", { layout: { ...root, traffic_lights: [x, y] } });
  }

  render() {
    const t = theme(), w = window(), root = layout(), sidebar = findNode(root, "sidebar");
    const space = activeSpace(), p = project(), scm = space ? shared(SCM)?.[space.id] : null;
    const active = space ? shared(ACTIVE)?.[space.id] : null;
    const stop = (_e, cx) => cx.stop_propagation();
    // Glass: related controls sit together in one floating capsule, like macOS toolbars.
    const group = (id, kids) => h_flex().id(id).h(32).px(3).gap(1).flex_initial().min_w(0).items_center().rounded_full().bg(t.raised).border_1().border_color(t.border).shadow_sm().overflow_hidden().children(kids);
    const lights = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen
      ? ((root?.traffic_lights?.[0] ?? 14) + BUTTON_SPAN) / (settings()?.zoom ?? 1) : 10;
    const chip = (id, children, tip, action, strong = false) => h_flex().id(id).h(26).px(8).gap(6).flex_initial().min_w(0).items_center().rounded_full().cursor_pointer()
      .text_color(strong ? t.foreground : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", stop).on_click(action).children(children);
    // Equal flex growth keeps the search centered on the window. The right slot's
    // extra basis cancels the difference between the traffic-light inset and pr(8).
    const rightInset = lights - 8;
    const panel = h_flex().id("tb-panel").size(26).flex_none().flex().items_center().justify_center().rounded_full().cursor_pointer()
      .text_color(findNode(root, "sidebar-panel") && !findNode(root, "sidebar-panel").hidden ? t.foreground : t.dim).hover((s) => s.bg(t.hover)).tooltip("Toggle the tool panel (⌘B)")
      .on_mouse_down("left", stop).on_click(() => run("layout.toggle", { id: "sidebar-panel" }))
      .child(svg("mods/workspace-chrome/panel-left.svg").size(15));
    return h_flex().id("wb-titlebar").size_full().min_w(0).pl(lights).pr(8).gap(2).items_center().text_size(12.8)
      .child(h_flex().flex_1().flex_basis(0).min_w(0).h_full().items_center().gap(6).overflow_hidden()
        .child(h_flex().flex_initial().min_w(0).items_center().gap(6)
          .child(image("frame/welcome/herdr.png").size(20).rounded(5).flex_none())
          .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child("Herdr")))
        .child(panel))
      .child(h_flex().flex_1().flex_basis(0).min_w(0).h_full().items_center().justify_center()
        .child(h_flex().id("tb-search").w(420).max_w_full().min_w(0).h(30).px(12).gap(8).items_center().border_1().border_color(t.border).cursor_pointer()
          .rounded_full().bg(t.raised).shadow_sm()
          .text_color(t.dim).hover((s) => s.border_color(t.input))
          .on_mouse_down("left", stop).on_click((_e, cx) => openSearch("files", false, cx))
          .child(svg("mods/workspace-chrome/search.svg").size(13))
          .child(div().flex_1().min_w(0).truncate().text_size(12).child(active?.rel ? `${p?.name ?? ""} — ${active.rel}` : `Search files in ${p?.name ?? "this project"}…`))
          .child(div().text_size(11).child("⌘P"))))
      .child(h_flex().flex_1().flex_basis(Math.max(0, rightInset)).min_w(0).h_full().items_center().justify_end().gap(2).overflow_hidden()
        .when(Boolean(scm?.branch), (e) => e.child(group("tb-right", [
          chip("tb-branch", [
            svg("mods/workspace-chrome/git-branch.svg").size(13).text_color(t.accent),
            div().flex_1().min_w(0).max_w(220).truncate().child(scm.branch),
            scm.ahead ? div().text_size(11).text_color(t.dim).child(`↑${scm.ahead}`) : null,
            scm.behind ? div().text_size(11).text_color(t.dim).child(`↓${scm.behind}`) : null,
            svg("mods/files/chevron-down.svg").size(10).text_color(t.dim),
          ].filter(Boolean), "Switch branch", () => openOverlay({ mod: "ide-branches", kind: "popup", width: 460, height: 520, props: { mode: "switch" } })),
          h_flex().id("tb-worktree").size(26).flex_none().flex().items_center().justify_center().rounded_full().cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Switch worktree (stays in this space)")
            .on_mouse_down("left", stop).on_click(() => openOverlay({ mod: "ide-worktrees", kind: "popup", width: 520, height: 460 }))
            .child(svg("mods/ide-explorer/icons/worktree.svg").size(14)),
        ])))
        .when(Boolean(w?.buttons), (e) => e
          .child(div().id("w-min").size(26).flex().items_center().justify_center().rounded(9).hover((s) => s.bg(t.hover)).on_mouse_down("left", stop).on_click(() => run("window.minimize")).child("−"))
          .child(div().id("w-max").size(26).flex().items_center().justify_center().rounded(9).hover((s) => s.bg(t.hover)).on_mouse_down("left", stop).on_click(() => run("window.maximize")).child("□"))
          .child(div().id("w-close").size(26).flex().items_center().justify_center().rounded(9).hover((s) => s.bg(t.hover)).on_mouse_down("left", stop).on_click(() => run("window.close")).child(svg("mods/pane/close.svg").size(12)))));
  }
}

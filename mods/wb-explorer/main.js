// The IDE's Explorer: the space's PROJECT FOLDER as a tree. It never follows `cd`.
// Single click opens a preview tab, double click keeps it; right click for file actions.
// Drag a file onto a terminal (Claude) to paste its path.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, VirtualListScrollHandle, Scrollbar } from "gpui-base";
import { exec, watchFolder, theme, shared, setShared, openOverlay, pickFolder, checking, run, notify, nextCommand } from "herdr";
import { ACTIVE, activeSpace, project, ensureProject, setRoot, openInEditor, fileTint, relTo } from "./common.js";

const PER_FOLDER = 1000, TOTAL = 8000;
const HIDDEN = new Set([".git", ".DS_Store"]);

async function directory(path, on) {
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 1000 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Can't list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) if (!HIDDEN.has(fields[i + 1])) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
}

const storeKey = (root) => `open:${root}`;
const loadOpen = (root) => { try { return new Set(JSON.parse(localStorage.getItem(storeKey(root)) ?? "[]")); } catch { return new Set(); } };
const saveOpen = (root, set) => { try { localStorage.setItem(storeKey(root), JSON.stringify([...set])); } catch {} };

export default class Explorer extends View {
  init(_props, cx) {
    this.context = null;
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set();
    this.marks = {}; this.folderMarks = {}; this.ignored = new Set();
    this.scroll = VirtualListScrollHandle.new();
    this.handle = cx.focus_handle();
    this.cursor = null; this.keyboard = false; this.lastClick = null;
    this.focusAt = shared("ide.explorer.focus");
    this.afterAt = shared("ide.files.after")?.at;
    this.revealAt = shared("ide.reveal")?.at;
    this.activeKey = null;
    if (checking()) return;
    cx.timer.every(250, (cx) => this.tick(cx));
    cx.timer.every(15000, (cx) => this.refresh(cx));
    // ⌘⇧E and pane.go hand the keyboard to the tree.
    cx.timer.every(250, () => { const f = shared("ide.explorer.focus"); if (f !== this.focusAt) { this.focusAt = f; this.handle.focus(); this.keyboard = true; } });
    cx.spawn(async (cx) => { for (;;) { const c = await nextCommand(); if (c === "focus") { this.handle.focus(); this.keyboard = true; cx.notify(); } } });
    // File events only mark things stale; at most one reload per second.
    cx.timer.every(1000, (cx) => {
      if (this.stale) { this.stale = false; this.marksStale = false; this.refresh(cx); }
      else if (this.marksStale) { this.marksStale = false; this.loadMarks(this.context, cx); }
    });
  }

  // From a timer: work started while drawing never runs.
  tick(cx) {
    const space = activeSpace();
    if (space && !project(space)) { ensureProject(space); return; }
    const p = project();
    const key = p ? `${p.on ?? ""}|${p.path}` : null;
    if (key !== this.context?.key) this.switchTo(p, key, cx);
    this.takeAfter(cx);
    this.takeReveal(cx);
    // Follow the editor: highlight and reveal the file it shows.
    const a = space ? shared(ACTIVE)?.[space.id] : null;
    const activeKey = a?.path ?? null;
    if (activeKey !== this.activeKey) {
      this.activeKey = activeKey;
      if (activeKey && this.root && activeKey.startsWith(this.root + "/")) this.reveal(activeKey, cx, false);
      cx.notify();
    }
  }

  switchTo(p, key, cx) {
    this.watching?.cancel?.();
    this.watching = null;
    this.context = { key, id: Symbol() };
    this.root = p?.path ?? null; this.on = p?.on ?? null;
    this.entries = new Map(); this.pending = new Set();
    this.folders = this.root ? loadOpen(this.root) : new Set();
    this.marks = {}; this.folderMarks = {}; this.ignored = new Set(); this.error = null; this.limited = false; this.loading = false;
    this.refresh(cx);
    cx.notify();
  }

  current(context) { return this.context === context; }

  watch(cx) {
    if (this.on || this.watching || !this.root) return;
    const context = this.context, root = this.root;
    cx.spawn(async (cx) => {
      try {
        while (this.current(context)) {
          this.watching = watchFolder(root);
          const changed = await this.watching;
          this.watching = null;
          if (!this.current(context)) return;
          // .git churn alone (Claude committing, fetches) only changes marks.
          if (changed.length && changed.every((p) => p.includes("/.git/") || p.endsWith("/.git"))) { this.marksStale = true; continue; }
          // Churn inside ignored build folders doesn't change what's listed.
          if (changed.length && changed.every((p) => /\/(node_modules|\.next|dist|build|target|\.venv|__pycache__)\//.test(p))) continue;
          this.stale = true;
        }
      } catch { this.watching = null; }
    });
  }

  async loadFolder(path, context) {
    const entries = await directory(path ? `${this.root}/${path}` : this.root, this.on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    if (!this.root || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async (cx) => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          try { await this.loadFolder(path, context); }
          catch (e) { if (!path) throw e; this.folders.delete(path); this.entries.delete(path); }
        }
        this.error = null;
        this.watch(cx);
      } catch (e) { if (this.current(context)) this.error = String(e.message ?? e); }
      finally { if (this.current(context)) this.loading = false; cx.notify(); }
      this.loadMarks(context, cx);
    });
  }

  loadMarks(context, cx) {
    const cwd = this.root, on = this.on;
    cx.spawn(async (cx) => {
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
      const marks = {}, folderMarks = {}, ignored = new Set();
      if (top?.code === 0) {
        const base = top.stdout.trim(), rank = { A: 1, M: 2, D: 2, U: 3 };
        const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
        const skipped = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=normal"], { cwd, on }).catch(() => null);
        for (const entry of (skipped?.code === 0 ? skipped.stdout.split("\0") : []).filter((e) => e.startsWith("!!")).slice(0, TOTAL)) ignored.add(`${base}/${entry.slice(3).replace(/\/$/, "")}`);
        for (const entry of (status?.code === 0 ? status.stdout.split("\0").filter(Boolean) : []).slice(0, TOTAL)) {
          const xy = entry.slice(0, 2), mark = xy === "??" ? "U" : xy.includes("A") ? "A" : xy.includes("U") ? "!" : xy.includes("D") ? "D" : "M";
          let at = `${base}/${entry.slice(3)}`;
          marks[at] = mark;
          while (at.length > base.length && at.includes("/")) {
            at = at.slice(0, at.lastIndexOf("/"));
            const now = folderMarks[at], next = mark === "D" ? "M" : mark;
            if (!now || (rank[next] ?? 1) > (rank[now] ?? 1)) folderMarks[at] = next;
          }
        }
      }
      if (!this.current(context)) return;
      this.marks = marks; this.folderMarks = folderMarks; this.ignored = ignored;
      cx.notify();
    });
  }

  setOpen(path, open, cx) {
    if (open) {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e.message ?? e); }
          finally { if (this.current(context)) this.pending.delete(path); cx.notify(); }
        });
      }
    } else {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) { this.folders.delete(folder); this.entries.delete(folder); }
    }
    saveOpen(this.root, this.folders);
    cx.notify();
  }

  collapseAll(cx) {
    this.folders = new Set();
    for (const k of [...this.entries.keys()]) if (k) this.entries.delete(k);
    saveOpen(this.root, this.folders);
    cx.notify();
  }

  // Opens the folders above a file and scrolls to it.
  reveal(abs, cx, scroll = true) {
    if (!this.root || !abs.startsWith(this.root + "/")) return;
    const parts = relTo(this.root, abs).split("/");
    parts.pop();
    let at = "";
    for (const part of parts) { at = at ? `${at}/${part}` : part; if (!this.folders.has(at)) this.setOpen(at, true, cx); }
    this.scrollTo = relTo(this.root, abs);
    this.scrollTries = scroll ? 8 : 4;
  }

  takeReveal(cx) {
    const r = shared("ide.reveal");
    if (!r || r.at === this.revealAt) return;
    this.revealAt = r.at;
    this.reveal(r.path, cx, true);
  }

  takeAfter(cx) {
    const after = shared("ide.files.after");
    if (!after || after.at === this.afterAt) return;
    this.afterAt = after.at;
    if (after.root !== this.root) return;
    if (after.moved) {
      const { from, to } = after.moved;
      this.folders = new Set([...this.folders].map((f) => (f === from || f.startsWith(`${from}/`) ? to + f.slice(from.length) : f)));
      this.entries = new Map([...this.entries].filter(([f]) => f !== from && !f.startsWith(`${from}/`)));
    }
    if (after.expand) after.expand.split("/").reduce((at, part) => { const next = at ? `${at}/${part}` : part; this.folders.add(next); return next; }, "");
    saveOpen(this.root, this.folders);
    this.loading = false;
    this.refresh(cx);
    if (after.send) this.sendToClaude(after.send, cx);
  }

  // The prompt fills in through a borrowed clipboard; nothing is submitted.
  sendToClaude({ tab, terminal, text }, cx) {
    const before = cx.read_from_clipboard();
    cx.write_to_clipboard(text);
    run("tab.select", { id: tab });
    run("pane.focus", { terminal });
    cx.timer.after(250, (cx) => {
      run("terminal.paste");
      cx.timer.after(700, (cx) => { if (before !== undefined) cx.write_to_clipboard(before); });
    });
  }

  menu(rel, dir) {
    openOverlay({ mod: "ide-fileops", kind: "popup", width: 240, height: rel ? (dir ? 470 : 558) : 330, props: { mode: "menu", root: this.root, on: this.on, rel, dir, space: activeSpace()?.id } });
  }

  dialog(action) {
    if (!this.root) return;
    openOverlay({ mod: "ide-fileops", kind: "dialog", width: 420, props: { mode: "name", action, root: this.root, on: this.on, rel: "", dir: true, space: activeSpace()?.id } });
  }

  openFolder(cx) {
    const space = activeSpace();
    if (!space) return;
    if (space.machine) { notify({ title: "Open Folder works for this Mac's spaces", body: "On another machine, right-click a folder → Set as project root.", level: "warning" }); return; }
    cx.spawn(async () => {
      const folder = await pickFolder({ prompt: "Open folder as this space's project" });
      if (folder) setRoot(space.id, folder, null);
    });
  }

  // The visible tree as plain data, one item per row; elements are built only for
  // the rows on screen (v_virtual_list).
  flatten(prefix = "", depth = 0, out = [], inIgnored = false) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, abs = `${this.root}/${path}`;
      const ignored = inIgnored || this.ignored.has(abs), open = this.folders.has(path);
      out.push({ path, abs, name: entry.name, dir: entry.dir, depth, open, ignored, parent: prefix,
        mark: ignored ? null : entry.dir ? this.folderMarks[abs] : this.marks[abs], loading: entry.dir && open && this.pending.has(path) });
      if (entry.dir && open) this.flatten(path, depth + 1, out, ignored);
    }
    return out;
  }

  row(item, t) {
    const color = item.ignored ? t.dim : item.mark === "U" || item.mark === "A" ? t.ansi2 : item.mark === "D" || item.mark === "!" ? t.ansi1 : item.mark ? t.blocked : null;
    const selected = !item.dir && item.abs === this.activeKey, cursor = this.keyboard && item.path === this.cursor;
    return h_flex().id(`f-${item.path}`).h(24).w_full().flex_none().pl(6 + item.depth * 14).pr(8).gap(5).items_center().cursor_pointer().rounded(9)
      .when(selected, (e) => e.bg(t.selected)).when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .when(cursor, (e) => e.border_1().border_color(t.accent))
      .drag_paths([item.abs], { on: this.on })
      .child(item.dir ? svg(`mods/files/chevron-${item.open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
      .child(item.dir
        ? svg("mods/files/folder.svg").size(14).flex_none().text_color(color ?? t.muted)
        : div().w(14).flex_none().flex().justify_center().child(div().size(7).rounded(2).bg(item.ignored ? t.dim : fileTint(item.name, t))))
      .child(div().flex_1().min_w(0).truncate().text_color(color ?? t.foreground).child(item.name))
      .when(item.loading, (e) => e.child(svg("mods/workspace-chrome/spinner.svg").size(10).spin(900).text_color(t.dim)))
      .when(Boolean(item.mark) && !item.dir, (e) => e.child(div().w(12).flex_none().text_size(10.5).text_color(color).child(item.mark)))
      .when(Boolean(item.mark) && item.dir, (e) => e.child(div().size(6).flex_none().rounded(3).bg(color)));
  }

  // Click: folders toggle, files open as a preview; a second click within 400ms keeps it.
  activate(item, cx, pin = false) {
    this.cursor = item.path;
    if (item.dir) { this.setOpen(item.path, !item.open, cx); return; }
    openInEditor({ path: item.abs, on: this.on, rel: item.path, preview: !pin });
  }

  key(e, cx) {
    const items = this.items ?? [], at = Math.max(0, items.findIndex((x) => x.path === this.cursor)), item = items[at];
    const mod = e.modifiers ?? {};
    const go = (i) => { const next = items[Math.max(0, Math.min(items.length - 1, i))]; if (next) { this.cursor = next.path; this.scroll.scroll_to_item(items.indexOf(next)); } };
    this.keyboard = true;
    if (e.key === "down") go(at + 1);
    else if (e.key === "up") go(at - 1);
    else if (e.key === "home") go(0);
    else if (e.key === "end") go(items.length - 1);
    else if (e.key === "pagedown") go(at + 20);
    else if (e.key === "pageup") go(at - 20);
    else if (e.key === "right" && item?.dir) { if (!item.open) this.setOpen(item.path, true, cx); else go(at + 1); }
    else if (e.key === "left" && item) { if (item.dir && item.open) this.setOpen(item.path, false, cx); else if (item.parent) go(items.findIndex((x) => x.path === item.parent)); }
    else if (e.key === "enter" && item) this.activate(item, cx, true);
    else if (e.key === "space" && item && !item.dir) this.activate(item, cx, false);
    else if (e.key === "f2" && item) openOverlay({ mod: "ide-fileops", kind: "dialog", width: 420, props: { mode: "name", action: "rename", root: this.root, on: this.on, rel: item.path, dir: item.dir, space: activeSpace()?.id } });
    else if (e.key === "backspace" && mod.platform && item) openOverlay({ mod: "ide-fileops", kind: "dialog", width: 420, props: { mode: "trash", root: this.root, on: this.on, rel: item.path, dir: item.dir, space: activeSpace()?.id } });
    else if (e.key === "escape") { this.keyboard = false; }
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  tool(id, tip, icon, action, t) {
    return div().id(id).p(4).rounded(9).cursor_pointer().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => action(cx)).child(svg(icon).size(13));
  }

  render(cx) {
    const t = theme(), p = project();
    const items = this.root && !this.rootClosed ? this.flatten() : [];
    this.items = items;
    const byPath = new Map(items.map((x) => [x.path, x]));
    // Scroll requests run after layout; keep asking for a few frames while folders load.
    if (this.scrollTo) {
      const index = this.flatIndex(this.scrollTo);
      if (index >= 0) { this.scroll.scroll_to_item(index, "center"); this.scrollTo = null; }
      else if (--this.scrollTries <= 0) this.scrollTo = null;
    }
    const listHeight = Math.max(0, (this.size?.height ?? 600) - 60 - (this.limited ? 30 : 0));
    return v_flex().id("ide-explorer").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size, cx) => { if (!this.size || Math.abs(size.height - this.size.height) > 1) { this.size = size; cx.notify(); } }).size_full().min_h(0).bg(t.chrome).text_color(t.foreground).text_size(12.8)
      .child(h_flex().h(34).flex_none().pl(14).pr(8).gap(2).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child("EXPLORER"))
        .child(this.tool("ex-new-file", "New file", "mods/wb-explorer/icons/file-plus.svg", () => this.dialog("file"), t))
        .child(this.tool("ex-new-folder", "New folder", "mods/wb-explorer/icons/folder-plus.svg", () => this.dialog("folder"), t))
        .child(this.tool("ex-refresh", "Refresh", "mods/wb-explorer/icons/refresh.svg", (cx) => { this.loading = false; this.refresh(cx); }, t))
        .child(this.tool("ex-collapse", "Collapse folders", "mods/wb-explorer/icons/collapse.svg", (cx) => this.collapseAll(cx), t)))
      .child(h_flex().id("ex-project").h(26).flex_none().mx(5).px(10).gap(6).items_center().rounded(9).cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip(p ? `${p.path}\nThe project folder is fixed: it doesn't follow cd.` : "Choose a folder")
        .on_click((_e, cx) => { if (p) { this.rootClosed = !this.rootClosed; cx.notify(); } else this.openFolder(cx); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); if (this.root) this.menu("", true); })
        .child(svg(`mods/files/chevron-${this.rootClosed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().child((p?.name ?? "No folder").toUpperCase()))
        .child(div().id("ex-open-folder").p(3).rounded(7).text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip("Open another folder as this space's project")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); this.openFolder(cx); }).child(svg("mods/wb-explorer/icons/folder-open.svg").size(12)))
        .when(Boolean(p?.on), (e) => e.child(div().text_size(10.5).text_color(t.accent).child(p.on))))
      .child(div().id("ex-tree").relative().w_full().h(listHeight).flex_none().px(5)
        .on_mouse_down("right", () => { if (this.root && Date.now() - (this.itemMenuAt ?? 0) > 80) this.menu("", true); })
        .when(items.length > 0, (e) => e
          .child(v_virtual_list("ex-list", items.length, 24, (i) => items[i]?.path ?? String(i),
            (range) => items.slice(range.start, range.end).map((item) => this.row(item, t)))
            .track_scroll(this.scroll).size_full()
            .on_item_click((key, cx) => {
              const item = byPath.get(key);
              if (!item) return;
              const now = Date.now(), again = this.lastClick?.key === key && now - this.lastClick.at < 400;
              this.lastClick = { key, at: now }; this.keyboard = false;
              this.handle.focus();
              this.activate(item, cx, again);
              cx.notify();
            })
            .on_item_secondary_click((key) => { const item = byPath.get(key); if (item) { this.itemMenuAt = Date.now(); this.cursor = item.path; this.menu(item.path, item.dir); } }))
          .child(Scrollbar.vertical("ex-list").absolute().inset_0()))
        .when(!p, (e) => e.child(v_flex().p(14).gap(10).text_color(t.dim)
          .child(div().child("This space has no project folder yet."))
          .child(div().id("ex-pick").h(28).px(12).flex().items_center().justify_center().rounded(10).bg(t.solid).text_color(t.solid_foreground).cursor_pointer().on_click((_e, cx) => this.openFolder(cx)).child("Open Folder…"))))
        .when(Boolean(p) && (Boolean(this.error) || !this.entries.get("")?.length), (e) => e.child(div().p(12).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading…" : "Empty folder"))))
        .when(Boolean(this.limited), (e) => e.child(div().p(10).text_size(11).text_color(t.dim).child("Some entries are hidden (1,000 per folder, 8,000 in all)"))));
  }

  // The row index of a path in the flattened tree, or -1 while it isn't loaded yet.
  flatIndex(target) {
    let i = 0, found = -1;
    const walk = (prefix) => {
      for (const entry of this.entries.get(prefix) ?? []) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (path === target) { found = i; return true; }
        i++;
        if (entry.dir && this.folders.has(path) && walk(path)) return true;
      }
      return false;
    };
    walk("");
    return found;
  }
}

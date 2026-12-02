// The workbench's one search popup (⌘P, ⌘⇧F, or the field in the title bar). Files mode
// matches file names — empty shows the project's recent files — and content mode greps
// the project with ripgrep. Both read the space's fixed project folder, so another
// space's results never leak in; stale searches are dropped by run tokens.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { props, closeOverlay, theme, run, shared, setShared, exec, checking, readTextFile, writeTextFile, notify } from "herdr";
import { project, activeSpace, openInEditor, fileTint, RECENT, ACTIVE, GOTO, DIRTY, FILETABS } from "./common.js";
import { makeEntry, search } from "./score.js";

const SEARCH = "wb.search.request";
const LIMIT = 200, MAX_FILES = 300, MAX_MATCHES = 2000;
const close = () => (props()?.overlay ? closeOverlay(props().overlay) : run("mod.open", { name: "wb-search" }));

export default class Search extends View {
  init(_props, cx) {
    const req = props()?.mode ? props() : (shared(SEARCH) ?? {});
    this.mode = req.mode === "content" ? "content" : "files";
    this.line = Boolean(req.line);
    this.entries = []; this.results = []; this.groups = []; this.flat = [];
    this.at = 0;
    this.folded = new Set(); this.total = 0; this.status = "Reading files…";
    this.caseSensitive = false; this.regex = false; this.word = false;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Search this project…   (name:42 for a line, :42 in the open file)" });
    this.include = InputState.new({ placeholder: "files to include, e.g. src/**/*.ts" });
    this.replaceInput = InputState.new({ placeholder: "Replace (in every matching file)" });
    if (this.line) { this.input.set_value(":"); this.query = ":"; } else this.query = "";
    this.input.on("change", (_e, cx) => { this.query = this.input.value(); this.refilter(cx); cx.notify(); });
    this.input.on("submit", (_e, cx) => {
      if (this.mode === "content" && this.dirty) { this.find(cx); return; }
      this.open(this.selected(), cx);
    });
    this.include.on("submit", (_e, cx) => this.find(cx));
    this.input.focus();
    cx.timer.after(150, () => this.input.focus());
    this.key = this.projectKey();
    this.requestAt = (shared(SEARCH) ?? {}).at;
    this.load(cx);
    if (checking()) return;
    // Typing in content mode greps a moment after the last key; a project switch starts over.
    cx.timer.every(200, (cx) => this.tick(cx));
  }

  projectKey() {
    const p = project();
    return p ? `${p.on ?? ""}|${p.path}` : null;
  }

  tick(cx) {
    const req = shared(SEARCH);
    if (req && req.at !== this.requestAt) { this.requestAt = req.at; this.applyRequest(req, cx); return; }
    const key = this.projectKey();
    if (key !== this.key) {
      this.key = key;
      this.entries = []; this.results = []; this.groups = []; this.flat = []; this.total = 0; this.at = 0;
      this.root = null; this.on = null;
      if (this.mode === "files") this.load(cx); else if (this.query) this.find(cx); else cx.notify();
      return;
    }
    if (this.mode === "content" && this.dirty && Date.now() - this.typedAt > 320) { this.dirty = false; this.find(cx); }
  }

  // ---- Files: every tracked and untracked file of the project. ----
  load(cx) {
    const { cwd, on } = this.location();
    if (!cwd) { this.status = "No project folder in this space"; return; }
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-prefix"], { cwd, on });
        const inGit = top.code === 0;
        const r = inGit
          ? await exec("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd, on })
          : await exec("rg", ["--files", "--hidden", "-g", "!.git", "--null"], { cwd, on });
        if (r.code !== 0) throw new Error(r.stderr || "Cannot list files");
        const gone = inGit ? new Set((await exec("git", ["ls-files", "-z", "--deleted"], { cwd, on })).stdout.split("\0")) : new Set();
        if (this.key !== `${on ?? ""}|${cwd}`) return;
        this.root = cwd; this.on = on;
        this.entries = [...new Set(r.stdout.split(/[\0\n]/).filter((f) => f && !gone.has(f)))].sort().map(makeEntry);
        this.status = null;
        this.refilter(cx);
      } catch (e) { this.status = String(e); }
      finally { cx.notify(); }
    });
  }

  // The project folder of the space whose search asked, read now so a switch is seen.
  location() {
    const p = project();
    return { cwd: p?.path ?? null, on: p?.on ?? null };
  }

  // ":42" → a line in the shown file; "name:42" → that line of a file.
  parse() {
    const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(this.query.trim());
    return m ? { name: m[1], line: +m[2], column: m[3] ? +m[3] : 1 } : { name: this.query.trim(), line: null };
  }

  refilter(cx) {
    if (this.mode === "files") {
      const q = this.parse();
      this.line = q.line; this.column = q.column;
      if (!q.name) {
        const space = activeSpace(), recent = space ? shared(RECENT)?.[space.id] ?? [] : [];
        const rel = new Set(recent.filter((r) => r.path.startsWith(`${this.root}/`)).map((r) => r.path.slice(this.root.length + 1)));
        this.results = q.line ? [] : [...rel].map(makeEntry);
        this.recent = true;
      } else { this.results = search(q.name, this.entries, LIMIT); this.recent = false; }
      this.at = 0;
      return;
    }
    // Content: a keystroke only marks the query dirty; tick() greps.
    if (!this.query.trim()) { this.groups = []; this.flat = []; this.total = 0; this.status = null; this.at = 0; cx?.notify(); return; }
    this.typedAt = Date.now(); this.dirty = true;
    cx?.notify();
  }

  // ---- Content: ripgrep over the project folder, git grep as fallback. ----
  find(cx) {
    this.confirmReplace = false;
    this.dirty = false;
    const p = project(), query = this.input.value();
    const token = Symbol();
    this.token = token;
    if (!p || !query.trim()) { this.groups = []; this.flat = []; this.total = 0; this.status = p ? null : "No project folder in this space"; cx.notify(); return; }
    this.status = "Searching…";
    cx.notify();
    const args = ["--line-number", "--column", "--no-heading", "--color", "never", "--max-columns", "300", "--max-columns-preview", "--max-count", "200", "--hidden", "-g", "!.git", "--null"];
    args.push(this.caseSensitive ? "--case-sensitive" : "--ignore-case");
    if (!this.regex) args.push("--fixed-strings");
    if (this.word) args.push("--word-regexp");
    const include = this.include.value().trim();
    for (const glob of include ? include.split(",").map((g) => g.trim()).filter(Boolean) : []) args.push("-g", glob);
    args.push("--", query, ".");
    cx.spawn(async (cx) => {
      let r = await exec("rg", args, { cwd: p.path, on: p.on, timeout: 20000 }).catch(() => null);
      let nullSep = true;
      if (!r || (r.code > 1 && /not found|No such file/i.test(r.stderr ?? ""))) {
        nullSep = false;
        const g = ["grep", "-n", "--column", "-I", ...(this.caseSensitive ? [] : ["-i"]), ...(this.regex ? ["-E"] : ["-F"]), ...(this.word ? ["-w"] : []), "-e", query];
        r = await exec("git", g, { cwd: p.path, on: p.on, timeout: 20000 }).catch(() => null);
      }
      if (this.token !== token) return;
      if (!r) { this.status = "Search failed"; cx.notify(); return; }
      if (r.code > 1 && !r.stdout) { this.status = (r.stderr || "Search failed").trim().split("\n")[0]; this.groups = []; this.flat = []; cx.notify(); return; }
      const byFile = new Map();
      let total = 0;
      for (const line of r.stdout.split("\n")) {
        if (!line || total >= MAX_MATCHES) continue;
        let file, rest;
        if (nullSep) { const i = line.indexOf("\0"); if (i < 0) continue; file = line.slice(0, i); rest = line.slice(i + 1); }
        else { const m = /^([^:]+):(.*)$/.exec(line); if (!m) continue; file = m[1]; rest = m[2]; }
        const m = /^(\d+):(\d+):(.*)$/.exec(rest);
        if (!m) continue;
        file = file.replace(/^\.\//, "");
        if (!byFile.has(file)) { if (byFile.size >= MAX_FILES) continue; byFile.set(file, []); }
        byFile.get(file).push({ line: +m[1], column: +m[2], text: m[3] });
        total++;
      }
      this.groups = [...byFile.entries()].map(([file, matches]) => ({ file, matches }));
      const flat = [];
      for (const g of this.groups) for (const m of g.matches) { m.at = flat.length; flat.push({ file: g.file, ...m }); }
      this.flat = flat;
      this.total = total;
      this.root = p.path; this.on = p.on;
      this.status = total ? null : "No results";
      this.at = 0;
      cx.notify();
    });
  }

  // Replaces every match in the listed files, from what's on disk now. Files with
  // unsaved edits are skipped; a file that changed meanwhile refuses the write.
  replaceAll(cx) {
    if (!this.groups.length || this.replacing || !this.root || this.on) return;
    if (!this.confirmReplace) { this.confirmReplace = true; cx.notify(); return; }
    this.confirmReplace = false; this.replacing = true;
    const q = this.input.value(), repl = this.replaceInput.value(), root = this.root;
    let src = this.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (this.word) src = `\\b(?:${src})\\b`;
    const re = new RegExp(src, "gm" + (this.caseSensitive ? "" : "i"));
    const dirty = shared(DIRTY) ?? {}, tabs = shared(FILETABS) ?? {};
    const unsaved = new Set(Object.entries(tabs).filter(([u]) => dirty[u]).map(([, e]) => e.path));
    const files = this.groups.map((g) => g.file);
    cx.notify();
    cx.spawn(async (cx) => {
      let changed = 0, count = 0; const skipped = [], failed = [];
      for (const file of files) {
        const path = `${root}/${file}`;
        if (unsaved.has(path)) { skipped.push(file); continue; }
        try {
          const text = await readTextFile(path);
          const n = (text.match(re) ?? []).length;
          if (!n) continue;
          const next = this.regex ? text.replace(re, repl) : text.replace(re, () => repl);
          await writeTextFile(path, next, text);
          changed++; count += n;
        } catch (e) { failed.push(file); }
      }
      this.replacing = false;
      notify({ title: `Replaced ${count} in ${changed} file${changed === 1 ? "" : "s"}`, body: [skipped.length ? `Skipped (unsaved): ${skipped.join(", ")}` : "", failed.length ? `Failed: ${failed.join(", ")}` : ""].filter(Boolean).join("\n") || undefined, level: failed.length ? "warning" : "success" });
      this.find(cx);
    });
  }

  applyRequest(req, cx) {
    const mode = req.mode === "content" ? "content" : "files";
    this.input.focus();
    if (req.line) {
      this.mode = "files"; this.line = true;
      this.input.set_value(":");
      this.query = ":";
      this.refilter(cx);
    } else if (this.mode !== mode) this.setMode(mode, cx);
    else if (mode === "content" && this.query.trim()) this.find(cx);
    cx.notify();
  }

  setMode(mode, cx) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.at = 0; this.status = null;
    this.confirmReplace = false;
    if (mode === "content") { this.dirty = false; if (this.query.trim()) this.find(cx); else { this.groups = []; this.flat = []; this.total = 0; } }
    else { this.groups = []; this.flat = []; this.total = 0; this.refilter(cx); }
    this.input.focus();
    cx.notify();
  }

  selected() {
    return this.mode === "files" ? this.results[this.at] : this.flat[this.at];
  }

  move(delta) {
    const count = this.mode === "files" ? this.results.length : this.flat.length;
    if (!count) return;
    this.at = Math.max(0, Math.min(count - 1, this.at + delta));
    this.scrollToSelection();
  }
  // The row the selection sits on: match rows shift by the file headings above them.
  scrollToSelection() {
    if (this.mode === "files") { this.scroll.scroll_to_item(this.at + (this.recent && this.results.length ? 1 : 0)); return; }
    let row = 0, left = this.at;
    for (const g of this.groups) {
      if (left < g.matches.length) { row += this.folded.has(g.file) ? 0 : 1 + left; break; }
      left -= g.matches.length;
      row += this.folded.has(g.file) ? 1 : 1 + g.matches.length;
    }
    this.scroll.scroll_to_item(row);
  }

  open(entry, cx) {
    if (this.mode === "files") {
      const q = this.parse();
      // ":42" alone moves the file the editor already shows.
      if (!q.name && q.line) {
        const a = shared(ACTIVE)?.[activeSpace()?.id];
        if (a?.uid) setShared(GOTO, { uid: a.uid, line: q.line, column: q.column ?? 1, at: `${Date.now()}` });
        close();
        return;
      }
      if (!entry || !this.root) return;
      openInEditor({ path: `${this.root}/${entry.path}`, on: this.on, rel: entry.path, ...(q.line ? { line: q.line, column: q.column } : {}) });
      close();
      return;
    }
    if (!entry || !this.root) return;
    openInEditor({ path: `${this.root}/${entry.file}`, on: this.on, rel: entry.file, line: entry.line, column: entry.column });
    close();
  }

  toggle(key, cx) { this[key] = !this[key]; this.find(cx); }

  flag(id, label, on, key, tip, t) {
    return div().id(id).h(20).px(4).flex().items_center().rounded(7).cursor_pointer().text_size(11).font_semibold().tooltip(tip)
      .bg(on ? t.accent + "33" : t.chrome).text_color(on ? t.foreground : t.dim).border_1().border_color(on ? t.accent : t.chrome)
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.toggle(key, cx)).child(label);
  }

  // The match line with the found text highlighted.
  preview(m, t) {
    const text = m.text.replace(/\t/g, "  "), start = Math.max(0, m.column - 1);
    const q = this.input.value();
    let len = q.length;
    if (this.regex) {
      try { const re = new RegExp(q, this.caseSensitive ? "" : "i"); const found = re.exec(m.text.slice(start)); len = found?.[0]?.length || q.length; } catch {}
    }
    const lead = start > 24 ? "…" + text.slice(start - 20, start) : text.slice(0, start);
    return h_flex().min_w(0).flex_1().overflow_hidden().whitespace_nowrap()
      .child(div().flex_none().text_color(t.muted).child(lead.trimStart()))
      .child(div().flex_none().bg(t.blocked + "40").rounded(2).child(text.slice(start, start + len)))
      .child(div().min_w(0).truncate().text_color(t.muted).child(text.slice(start + len)));
  }

  tab(id, label, on, t) {
    return h_flex().id(id).h(24).px(10).gap(5).flex_none().items_center().rounded_full().cursor_pointer().text_size(11.8)
      .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.setMode(id === "wb-sm-files" ? "files" : "content", cx))
      .child(label);
  }

  fileRow(entry, index, t) {
    const dir = entry.path.slice(0, entry.path.length - entry.name.length).replace(/\/$/, "");
    return h_flex().id(`wb-f-${entry.path}`).h(30).flex_none().px(10).gap(9).items_center().rounded(10).cursor_pointer()
      .when(index === this.at, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.at = index; this.open(entry, cx); })
      .child(svg("mods/files/file.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_none().max_w(300).truncate().child(entry.name))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dir));
  }

  render() {
    const t = theme();
    const field = (state, id) => div().id(id).h(26).flex_1().min_w(0).flex().items_center().rounded(8).border_1().border_color(t.input).bg(t.background).cursor_text()
      .child(Input.new(state).flex_1().h_full().text_size(11.8).text_color(t.foreground));
    const files = this.mode === "files";
    const results = files ? this.results : [];
    const count = files
      ? (this.entries.length ? `${this.results.length === LIMIT ? `${LIMIT}+` : this.results.length} of ${this.entries.length}` : "")
      : (this.total ? `${this.total}${this.total >= MAX_MATCHES ? "+" : ""} in ${this.groups.length} file${this.groups.length === 1 ? "" : "s"}` : "");
    return v_flex().id("wb-search").track_focus(this.handle).size_full().min_h(0).p(10).gap(8).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") return close();
        if (e.key === "down") this.move(1);
        else if (e.key === "up") this.move(-1);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().h(22).flex_none().gap(4).items_center()
        .child(this.tab("wb-sm-files", "文件", files, t))
        .child(this.tab("wb-sm-content", "内容", !files, t))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(count)))
      .child(h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(12).border_1().border_color(t.accent).bg(t.background)
        .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(files ? "⌘⇧F 内容" : "⌘P 文件")))
      .when(!files, (e) => e.child(h_flex().flex_none().gap(4).items_center()
        .child(this.flag("wb-case", "Aa", this.caseSensitive, "caseSensitive", "Match case", t))
        .child(this.flag("wb-word", "ab", this.word, "word", "Whole word", t))
        .child(this.flag("wb-re", ".*", this.regex, "regex", "Regular expression", t))
        .child(field(this.include, "wb-include"))
        .child(field(this.replaceInput, "wb-replace"))
        .child(div().id("wb-replace-all").h(26).px(8).flex().flex_none().items_center().rounded(8).cursor_pointer().text_size(11.5)
          .bg(this.confirmReplace ? t.ansi1 : t.raised).text_color(this.confirmReplace ? t.background : t.foreground).hover((x) => x.opacity(0.85))
          .tooltip(this.on ? "Remote projects: not supported" : "Replace every match in the listed files (unsaved files are skipped)")
          .on_click((_e, cx) => this.replaceAll(cx))
          .child(this.replacing ? "Replacing…" : this.confirmReplace ? `Confirm: ${this.groups.length} files` : "Replace all"))))
      .child(v_flex().id("wb-results").h(420).flex_none().overflow_y_scrollbar().track_scroll(this.scroll).gap(1)
        .when(files, (e) => e
          .when(Boolean(this.recent) && results.length > 0, (x) => x.child(div().px(10).pt(2).pb(4).text_size(10.5).font_semibold().text_color(t.dim).child("RECENT")))
          .children(results.map((entry, i) => this.fileRow(entry, i, t)))
          .when(!results.length, (x) => x.child(div().p(10).text_color(t.dim).child(this.status ?? (this.line && !this.parse().name ? `↵ go to line ${this.line} in the shown file` : this.recent ? "No recent files: type to search" : "No matching files")))))
        .when(!files, (e) => e
          .children(this.groups.flatMap((g) => {
            const name = g.file.split("/").pop(), dir = g.file.slice(0, -name.length).replace(/\/$/, ""), folded = this.folded.has(g.file);
            const head = h_flex().id(`wb-g-${g.file}`).h(24).flex_none().px(8).gap(5).items_center().rounded(9).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { folded ? this.folded.delete(g.file) : this.folded.add(g.file); this.scrollToSelection(); cx.notify(); })
              .child(svg(`mods/files/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
              .child(div().size(7).flex_none().rounded(2).bg(fileTint(name, t)))
              .child(div().flex_none().max_w(220).truncate().child(name))
              .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir))
              .child(div().px(5).rounded(10).bg(t.raised).text_size(10.5).text_color(t.muted).child(String(g.matches.length)));
            if (folded) return [head];
            return [head, ...g.matches.map((m, i) => h_flex().id(`wb-m-${g.file}-${i}`).h(22).flex_none().pl(30).pr(8).gap(6).items_center().rounded(9).cursor_pointer()
              .when(m.at === this.at, (x) => x.bg(t.selected)).when(m.at !== this.at, (x) => x.hover((s) => s.bg(t.hover)))
              .on_click((_e, cx) => { this.at = m.at; this.open({ file: g.file, ...m }, cx); })
              .child(div().w(34).flex_none().text_right().text_size(10.5).text_color(t.dim).child(String(m.line)))
              .child(this.preview(m, t)))];
          }))
          .when(!this.groups.length, (x) => x.child(div().p(10).text_color(t.dim).child(this.status ?? (this.query.trim() ? "No results" : "Type to search file contents"))))));
  }
}

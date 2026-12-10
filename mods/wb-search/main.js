// The workbench's one search popup (⌘P, ⌘⇧F, or the field in the title bar). Files mode
// matches file names — empty shows the project's recent files — and content mode greps
// the project with ripgrep. Both read the space's fixed project folder, so another
// space's results never leak in; stale searches are dropped by run tokens.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { props, closeOverlay, theme, run, shared, setShared, exec, checking, readTextFile, writeTextFile, notify } from "herdr";
import { project, activeSpace, openInEditor, fileTint, RECENT, ACTIVE, GOTO, DIRTY, FILETABS } from "./common.js";
import { makeEntry, search } from "./score.js";
import { SessionsController } from "./sessions.js";

const SEARCH = "wb.search.request";
const LIMIT = 200, MAX_FILES = 300, MAX_MATCHES = 2000;
const MODES = ["files", "content", "live", "archive"];
const isSessionMode = (mode) => mode === "live" || mode === "archive";
const searchMode = (mode) => MODES.includes(mode) ? mode : "files";
const isTab = (event) => event?.key === "tab" || event?.key === "Tab";
const close = () => (props()?.overlay ? closeOverlay(props().overlay) : run("mod.open", { name: "wb-search" }));

export default class Search extends View {
  init(_props, cx) {
    const req = props()?.mode ? props() : (shared(SEARCH) ?? {});
    this.mode = searchMode(req.mode);
    this.line = Boolean(req.line);
    this.entries = []; this.results = []; this.groups = []; this.flat = [];
    this.at = 0;
    this.folded = new Set(); this.total = 0; this.status = this.mode === "files" ? "Reading files…" : null;
    this.caseSensitive = false; this.regex = false; this.word = false;
    this.enterPending = false;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.query = typeof req.query === "string" ? req.query : this.line ? ":" : "";
    this.sessions = new SessionsController();
    this.include = InputState.new({ placeholder: "files to include, e.g. src/**/*.ts" });
    this.replaceInput = InputState.new({ placeholder: "Replace (in every matching file)" });
    this.createInput(this.query);
    this.include.on("submit", (_e, cx) => this.find(cx));
    if (!checking()) cx.timer.after(150, () => this.input.focus());
    this.key = this.projectKey();
    this.requestAt = (shared(SEARCH) ?? {}).at;
    setShared("wb.search.overlay", props()?.overlay);
    if (this.mode === "files") this.load(cx);
    else if (this.mode === "content" && this.query.trim()) this.find(cx);
    else if (isSessionMode(this.mode)) this.sessions.enter(this.query, cx, this.mode);
    if (checking()) return;
    // A project switch resets local file and content results. Session searches are global.
    cx.timer.every(200, (cx) => this.tick(cx));
  }

  inputPlaceholder() {
    return {
      files: "搜索文件… name:42 定位行，:42 跳到当前文件",
      content: "搜索文件内容…",
      live: "搜索活动会话…",
      archive: "搜索历史会话…",
    }[this.mode];
  }

  createInput(value = this.query) {
    this.input?.release?.();
    const input = InputState.new({ placeholder: this.inputPlaceholder() });
    this.input = input;
    if (value) input.set_value(value);
    input.on("change", (_event, cx) => { if (this.input === input) this.inputChanged(cx); });
    input.on("submit", (event, cx) => { if (this.input === input) this.submit(event, cx); });
    input.focus();
  }

  inputChanged(cx) {
    this.query = this.input.value();
    if (isSessionMode(this.mode)) this.sessions.update(this.query, cx, this.mode);
    else this.refilter(cx);
    cx.notify();
  }

  submit(event, cx) {
    if (this.enterPending) return;
    this.enterPending = true;
    cx.timer.after(80, () => { this.enterPending = false; });
    if (isSessionMode(this.mode)) {
      this.sessions.activate(cx, Boolean(event?.shift || event?.modifiers?.shift));
      return;
    }
    if (this.mode === "content" && this.dirty) { this.find(cx); return; }
    this.open(this.selected(), cx);
  }

  projectKey() {
    const p = project();
    return p ? `${p.on ?? ""}|${p.path}` : null;
  }

  tick(cx) {
    const key = this.projectKey();
    if (key !== this.key) {
      this.key = key;
      this.resetProjectResults();
      if (this.mode === "files") this.load(cx);
      else if (this.mode === "content" && this.query.trim()) this.find(cx);
      else cx.notify();
    }
    const req = shared(SEARCH);
    if (req && req.at !== this.requestAt) { this.requestAt = req.at; this.applyRequest(req, cx); return; }
    if (this.mode === "content" && this.dirty && Date.now() - this.typedAt > 320) { this.dirty = false; this.find(cx); }
  }

  resetProjectResults() {
    this.fileToken = Symbol();
    this.contentToken = Symbol();
    this.replaceToken = Symbol();
    this.loadingKey = null;
    this.entries = []; this.results = []; this.groups = []; this.flat = [];
    this.total = 0; this.at = 0; this.root = null; this.on = null; this.entryKey = null;
    this.folded = new Set();
    this.status = this.mode === "files" ? "Reading files…" : null;
    this.confirmReplace = false; this.replacing = false; this.dirty = false;
  }

  // ---- Files: every tracked and untracked file of the project. ----
  load(cx) {
    const { cwd, on } = this.location();
    const key = this.projectKey(), token = Symbol();
    this.fileToken = token;
    this.loadingKey = key;
    if (!cwd) { this.loadingKey = null; this.status = "No project folder in this space"; this.root = null; this.on = null; return; }
    this.status = "Reading files…";
    cx.spawn(async (cx) => {
      const current = () => this.fileToken === token && this.mode === "files" && this.key === key && this.projectKey() === key;
      try {
        const top = await exec("git", ["rev-parse", "--show-prefix"], { cwd, on });
        const inGit = top.code === 0;
        const r = inGit
          ? await exec("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd, on })
          : await exec("rg", ["--files", "--hidden", "-g", "!.git", "--null"], { cwd, on });
        if (r.code !== 0) throw new Error(r.stderr || "Cannot list files");
        const gone = inGit ? new Set((await exec("git", ["ls-files", "-z", "--deleted"], { cwd, on })).stdout.split("\0")) : new Set();
        if (!current()) return;
        this.root = cwd; this.on = on;
        this.entries = [...new Set(r.stdout.split(/[\0\n]/).filter((f) => f && !gone.has(f)))].sort().map(makeEntry);
        this.entryKey = key;
        this.status = null;
        this.refilter(cx);
      } catch (e) { if (current()) this.status = String(e); }
      finally {
        if (this.fileToken === token) this.loadingKey = null;
        if (current()) cx.notify();
      }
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
        const rel = new Set(recent.filter((r) => this.root && r.path.startsWith(`${this.root}/`)).map((r) => r.path.slice(this.root.length + 1)));
        this.results = q.line ? [] : [...rel].map(makeEntry);
        this.recent = true;
      } else { this.results = search(q.name, this.entries, LIMIT); this.recent = false; }
      this.at = 0;
      return;
    }
    // Content: a keystroke only marks the query dirty; tick() greps.
    if (!this.query.trim()) {
      this.contentToken = Symbol();
      this.groups = []; this.flat = []; this.total = 0; this.status = null; this.at = 0; this.dirty = false;
      cx?.notify(); return;
    }
    this.typedAt = Date.now(); this.dirty = true;
    cx?.notify();
  }

  // ---- Content: ripgrep over the project folder, git grep as fallback. ----
  find(cx) {
    if (this.mode !== "content") return;
    this.confirmReplace = false;
    this.dirty = false;
    const p = project(), query = this.input.value(), key = this.projectKey();
    const token = Symbol();
    this.contentToken = token;
    if (!p || !query.trim()) {
      this.groups = []; this.flat = []; this.total = 0;
      this.status = p ? null : "No project folder in this space";
      cx.notify(); return;
    }
    if (key !== this.key) return;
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
      const current = () => this.contentToken === token && this.mode === "content" && this.key === key && this.projectKey() === key && this.input.value() === query && !this.dirty;
      let r = await exec("rg", args, { cwd: p.path, on: p.on, timeout: 20000 }).catch(() => null);
      if (!current()) return;
      let nullSep = true;
      if (!r || (r.code > 1 && /not found|No such file/i.test(r.stderr ?? ""))) {
        nullSep = false;
        const g = ["grep", "-n", "--column", "-I", ...(this.caseSensitive ? [] : ["-i"]), ...(this.regex ? ["-E"] : ["-F"]), ...(this.word ? ["-w"] : []), "-e", query];
        r = await exec("git", g, { cwd: p.path, on: p.on, timeout: 20000 }).catch(() => null);
      }
      if (!current()) return;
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
      this.normalizeContentSelection();
      cx.notify();
    });
  }

  // Replaces every match in the listed files, from what's on disk now. Files with
  // unsaved edits are skipped; a file that changed meanwhile refuses the write.
  replaceAll(cx) {
    if (this.mode !== "content" || !this.groups.length || this.replacing || !this.root || this.on) return;
    if (!this.confirmReplace) { this.confirmReplace = true; cx.notify(); return; }
    this.confirmReplace = false; this.replacing = true;
    const q = this.input.value(), repl = this.replaceInput.value(), root = this.root, key = this.key;
    const regexMode = this.regex, word = this.word, caseSensitive = this.caseSensitive;
    const token = Symbol();
    this.replaceToken = token;
    let src = regexMode ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (word) src = `\\b(?:${src})\\b`;
    const re = new RegExp(src, "gm" + (caseSensitive ? "" : "i"));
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
          const next = regexMode ? text.replace(re, repl) : text.replace(re, () => repl);
          await writeTextFile(path, next, text);
          changed++; count += n;
        } catch (e) { failed.push(file); }
      }
      const current = () => this.replaceToken === token && this.mode === "content" && this.key === key && this.projectKey() === key && this.input.value() === q && !this.dirty;
      if (this.replaceToken === token) this.replacing = false;
      notify({ title: `Replaced ${count} in ${changed} file${changed === 1 ? "" : "s"}`, body: [skipped.length ? `Skipped (unsaved): ${skipped.join(", ")}` : "", failed.length ? `Failed: ${failed.join(", ")}` : ""].filter(Boolean).join("\n") || undefined, level: failed.length ? "warning" : "success" });
      if (current()) this.find(cx);
    });
  }

  applyRequest(req, cx) {
    const mode = req.line ? "files" : searchMode(req.mode);
    const query = typeof req.query === "string" ? req.query : req.line ? ":" : this.query;
    const queryChanged = query !== this.query;
    this.query = query;
    this.line = Boolean(req.line);
    if (this.mode !== mode) this.setMode(mode, cx);
    else {
      if (queryChanged) {
        this.input.set_value(query);
        if (isSessionMode(mode)) this.sessions.update(query, cx, mode);
        else if (mode === "files") this.refilter(cx);
        else { this.dirty = false; this.find(cx); }
      } else if (mode === "content" && this.query.trim()) this.find(cx);
      else if (isSessionMode(mode)) this.sessions.enter(this.query, cx, mode);
      else if (mode === "files") this.ensureFiles(cx);
    }
    this.input.focus();
    cx.notify();
  }

  setMode(mode, cx) {
    mode = searchMode(mode);
    if (this.mode === mode) return;
    const previous = this.mode;
    this.mode = mode;
    this.at = 0;
    this.confirmReplace = false;
    this.replacing = false;
    this.replaceToken = Symbol();
    this.contentToken = Symbol();
    this.fileToken = Symbol();
    this.loadingKey = null;
    this.createInput(this.query);
    if (isSessionMode(previous) && !isSessionMode(mode)) this.sessions.leave();
    if (isSessionMode(mode)) {
      if (isSessionMode(previous)) this.sessions.update(this.query, cx, mode);
      else this.sessions.enter(this.query, cx, mode);
    } else if (mode === "content") {
      this.status = null;
      this.dirty = false;
      if (this.query.trim()) this.find(cx);
      else { this.groups = []; this.flat = []; this.total = 0; }
    } else {
      this.groups = []; this.flat = []; this.total = 0;
      this.ensureFiles(cx);
      this.refilter(cx);
    }
    cx.notify();
  }

  ensureFiles(cx) {
    const key = this.projectKey();
    if (!key || (this.entryKey !== key && this.loadingKey !== key)) this.load(cx);
  }

  cycleMode(delta, cx) {
    const index = MODES.indexOf(this.mode);
    const next = (index + delta + MODES.length) % MODES.length;
    this.setMode(MODES[next], cx);
  }

  keyDown(event, cx) {
    const key = String(event?.key ?? "").toLowerCase();
    if (key === "escape") {
      this.sessions.leave();
      close();
    } else if (key === "down") {
      if (isSessionMode(this.mode)) this.sessions.move(1, cx);
      else this.move(1);
    } else if (key === "up") {
      if (isSessionMode(this.mode)) this.sessions.move(-1, cx);
      else this.move(-1);
    } else if (key === "enter") {
      this.submit(event, cx);
    } else if (isTab(event)) {
      this.cycleMode(event?.modifiers?.shift ? -1 : 1, cx);
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  selected() {
    if (this.mode === "files") return this.results[this.at];
    const selected = this.flat[this.at];
    return selected && !this.folded.has(selected.file) ? selected : null;
  }

  move(delta) {
    if (this.mode === "content") {
      const visible = this.contentVisibleIndices();
      if (!visible.length) return;
      const current = visible.indexOf(this.at);
      const position = current < 0 ? (delta > 0 ? -1 : visible.length) : current;
      this.at = visible[Math.max(0, Math.min(visible.length - 1, position + delta))];
      this.scrollToSelection();
      return;
    }
    const count = this.mode === "files" ? this.results.length : this.flat.length;
    if (!count) return;
    this.at = Math.max(0, Math.min(count - 1, this.at + delta));
    this.scrollToSelection();
  }

  contentVisibleIndices() {
    const visible = [];
    for (const group of this.groups) if (!this.folded.has(group.file)) {
      for (const match of group.matches) visible.push(match.at);
    }
    return visible;
  }

  normalizeContentSelection() {
    const visible = this.contentVisibleIndices();
    if (!visible.length) { this.at = 0; return; }
    if (visible.includes(this.at)) return;
    this.at = visible.find((index) => index > this.at) ?? visible[visible.length - 1];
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

  tab(mode, label, t) {
    const active = this.mode === mode;
    return h_flex().id(`wb-search-mode-${mode}`).h(25).px(10).gap(5).flex_none().items_center().rounded_full().cursor_pointer().text_size(11.8)
      .bg(active ? t.selected : t.chrome).text_color(active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.setMode(mode, cx))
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

  modeHint() {
    return {
      files: "文件名 · name:42 定位行 · :42 跳到当前文件",
      content: "内容匹配 · Enter 打开 · Tab / ⇧Tab 切换模式",
      live: "活动会话 · ↑↓ 预览 · Enter 聚焦 · Tab / ⇧Tab 切换模式",
      archive: "历史会话 · ↑↓ 预览 · Enter Chat · ⇧Enter 终端恢复",
    }[this.mode];
  }

  render() {
    const t = theme();
    const field = (state, id) => div().id(id).h(27).flex_1().min_w(0).flex().items_center().rounded(8).border_1().border_color(t.input).bg(t.background).cursor_text()
      .on_key_down((event, cx) => {
        const key = String(event?.key ?? "").toLowerCase();
        if (isTab(event) || key === "enter" || key === "up" || key === "down") cx.stop_propagation();
      })
      .child(Input.new(state).flex_1().h_full().text_size(11.8).text_color(t.foreground));
    const files = this.mode === "files";
    const count = files
      ? (this.entries.length ? `${this.results.length === LIMIT ? `${LIMIT}+` : this.results.length} / ${this.entries.length} 文件` : "")
      : this.mode === "content"
        ? (this.total ? `${this.total}${this.total >= MAX_MATCHES ? "+" : ""} 条 · ${this.groups.length} 个文件` : "")
        : this.mode === "live" ? `${this.sessions.live.length} 个活动会话` : `${this.sessions.archived.length} 个历史会话`;
    const localResults = v_flex().id("wb-results").w_full().flex_1().min_h(0).min_w(0).overflow_y_scrollbar().track_scroll(this.scroll).gap(1)
      .when(files, (e) => e
        .when(Boolean(this.recent) && this.results.length > 0, (x) => x.child(div().px(10).pt(2).pb(4).text_size(10.5).font_semibold().text_color(t.dim).child("最近打开")))
        .children(this.results.map((entry, index) => this.fileRow(entry, index, t)))
        .when(!this.results.length, (x) => x.child(div().p(10).text_color(t.dim).child(this.status ?? (this.line && !this.parse().name ? `↵ 跳到当前文件第 ${this.line} 行` : this.recent ? "没有最近文件：输入名称开始搜索" : "没有匹配的文件")))))
      .when(this.mode === "content", (e) => e
        .children(this.groups.flatMap((g) => {
          const name = g.file.split("/").pop(), dir = g.file.slice(0, -name.length).replace(/\/$/, ""), folded = this.folded.has(g.file);
          const head = h_flex().id(`wb-g-${g.file}`).h(24).flex_none().px(8).gap(5).items_center().rounded(9).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_event, cx) => {
              folded ? this.folded.delete(g.file) : this.folded.add(g.file);
              this.normalizeContentSelection();
              this.scrollToSelection();
              cx.notify();
            })
            .child(svg(`mods/files/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
            .child(div().size(7).flex_none().rounded(2).bg(fileTint(name, t)))
            .child(div().flex_none().max_w(220).truncate().child(name))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir))
            .child(div().px(5).rounded(10).bg(t.raised).text_size(10.5).text_color(t.muted).child(String(g.matches.length)));
          if (folded) return [head];
          return [head, ...g.matches.map((m, index) => h_flex().id(`wb-m-${g.file}-${index}`).h(22).flex_none().pl(30).pr(8).gap(6).items_center().rounded(9).cursor_pointer()
            .when(m.at === this.at, (x) => x.bg(t.selected)).when(m.at !== this.at, (x) => x.hover((s) => s.bg(t.hover)))
            .on_click((_event, cx) => { this.at = m.at; this.open({ file: g.file, ...m }, cx); })
            .child(div().w(34).flex_none().text_right().text_size(10.5).text_color(t.dim).child(String(m.line)))
            .child(this.preview(m, t)))];
        }))
        .when(!this.groups.length, (x) => x.child(div().p(10).text_color(t.dim).child(this.status ?? (this.query.trim() ? "没有匹配的内容" : "输入内容开始搜索")))));
    const body = isSessionMode(this.mode) ? this.sessions.render(null, { theme: t, mode: this.mode }) : localResults;
    return v_flex().id("wb-search").track_focus(this.handle).size_full().min_w(0).min_h(0).overflow_hidden().p(12).gap(8).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(h_flex().id("wb-search-modes").h(27).flex_none().gap(5).items_center()
        .child(this.tab("files", "文件", t))
        .child(this.tab("content", "内容", t))
        .child(this.tab("live", "活动会话", t))
        .child(this.tab("archive", "历史会话", t))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(t.dim).child(count)))
      .child(h_flex().id("wb-search-input-row").h(38).flex_none().px(10).gap(8).items_center().rounded(12).border_1().border_color(t.accent).bg(t.background)
        .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(13).text_color(t.foreground)))
      .child(h_flex().id("wb-search-hint").h(16).flex_none().items_center()
        .child(div().flex_1().text_size(10.5).text_color(t.dim).child(this.modeHint()))
        .child(div().text_size(10).text_color(t.dim).child("↑↓ 选择 · Tab / ⇧Tab 切换 · Esc 关闭")))
      .when(this.mode === "content", (e) => e.child(h_flex().id("wb-content-controls").flex_none().gap(5).items_center()
        .child(this.flag("wb-case", "Aa", this.caseSensitive, "caseSensitive", "Match case", t))
        .child(this.flag("wb-word", "ab", this.word, "word", "Whole word", t))
        .child(this.flag("wb-re", ".*", this.regex, "regex", "Regular expression", t))
        .child(field(this.include, "wb-include"))
        .child(field(this.replaceInput, "wb-replace"))
        .child(div().id("wb-replace-all").h(27).px(9).flex().flex_none().items_center().rounded(8).cursor_pointer().text_size(11.5)
          .bg(this.confirmReplace ? t.ansi1 : t.raised).text_color(this.confirmReplace ? t.background : t.foreground).hover((x) => x.opacity(0.85))
          .tooltip(this.on ? "Remote projects: not supported" : "Replace every match in the listed files (unsaved files are skipped)")
          .on_click((_event, cx) => this.replaceAll(cx))
          .child(this.replacing ? "替换中…" : this.confirmReplace ? `确认替换 ${this.groups.length} 个文件` : "全部替换"))))
      .child(body);
  }
}

// History lists provider sessions scoped to the active space's fixed project folder.
// Selecting a row opens its short transcript; the actions reopen it as a Chat
// session or start the provider's TUI in a terminal.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { appHome, exec, nextCommand, notify, readTextFile, run, shared, spaces, theme, checking } from "herdr";

const ROOTS = "ide.roots";
const PROVIDERS = [
  { id: "all", label: "全部" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "agy", label: "Agy" },
];
const PAGE_SIZE = 100;
const FULL_COLOR_PROVIDERS = new Set(["claude", "codex", "agy"]);

function providerIcon(provider, size, fallbackColor) {
  const path = `mods/chat/icons/providers/${provider}.svg`;
  return (FULL_COLOR_PROVIDERS.has(provider) ? image(path) : svg(path).text_color(fallbackColor)).size(size).flex_none();
}

const activeSpace = () => spaces().find((space) => space.active) ?? null;
const workspaceFolder = (space) => space ? shared(ROOTS)?.[space.id]?.path ?? space.folder ?? null : null;
const cliPath = () => `${appHome().replace(/\/+$/, "")}/mods/wb-history/history-cli.mjs`;
const sessionKey = (session) => `${session.provider}:${session.id ?? session.sessionRef}`;
const oneLine = (value, max = 120) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};
const relativeTime = (at, now = Date.now()) => {
  if (at == null || at === "") return "";
  const date = new Date(Number(at));
  if (Number.isNaN(date.getTime())) return "";
  const elapsed = Math.max(0, now - date.getTime());
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}m 前`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate()) return "昨天";
  if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / (60 * 60_000))}h 前`;
  return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};
const previewText = (value, max = 800) => {
  const text = String(value ?? "").replace(/\r\n?/g, "\n");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const argvList = (value) => Array.isArray(value) ? value.map(String) : typeof value === "string" && value ? [value] : [];

async function chatConfig() {
  const home = appHome().replace(/\/+$/, "");
  const [installed, settings] = await Promise.all([
    readTextFile(`${home}/mods/chat/config.json`),
    readTextFile(`${home}/data/herdr-chat/settings.json`),
  ]);
  return { installed: JSON.parse(installed || "{}"), settings: JSON.parse(settings || "{}") };
}

async function runtimeNode() {
  const home = appHome().replace(/\/+$/, "");
  let node = "node";
  try { node = JSON.parse((await readTextFile(`${home}/mods/chat/config.json`)) ?? "{}").node || node; } catch {}
  return node;
}

async function historyCliArgs(subcommand, args) {
  return { command: await runtimeNode(), args: [cliPath(), subcommand, ...args.map(String)] };
}

// Share the provider/session argv with workspace recovery. JSON argv and tab.new's
// structured command fields keep session refs out of shell interpolation.
async function stateCommand(pane, options) {
  const script = `${appHome().replace(/\/+$/, "")}/mods/wb-session-restore/state-cli.mjs`;
  const result = await exec(await runtimeNode(), [script, "command", JSON.stringify(pane), JSON.stringify(options)]);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "恢复命令生成失败").trim());
  const action = JSON.parse(result.stdout || "null");
  if (action?.kind !== "tab.new" || !action.args) throw new Error("恢复命令生成了无效的操作");
  if (options.spaceId && action.args.space !== options.spaceId) throw new Error("恢复命令没有指向当前空间");
  if (pane.kind === "chat") {
    const props = action.args.props;
    if (action.args.mod !== "chat" || props?.chat !== pane.chat || props?.provider !== pane.provider
      || props?.cwd !== pane.cwd || props?.session !== pane.sessionFile) throw new Error("Chat 恢复参数不完整");
  }
  if (pane.kind === "agent" && (!Array.isArray(action.args.argv) || !action.args.argv.length)) throw new Error("终端恢复命令缺少启动参数");
  return action;
}

function button(id, label, selected, t, action, tip = null) {
  return h_flex().id(id).h(22).px(8).flex_none().items_center().justify_center().rounded_full().cursor_pointer()
    .text_size(11.5).when(selected, (e) => e.bg(t.selected).text_color(t.foreground))
    .when(!selected, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .when(Boolean(tip), (e) => e.tooltip(tip))
    .on_click(action).child(div().child(label));
}

export default class History extends View {
  init(_props, cx) {
    this.provider = "all";
    this.query = "";
    this.sessions = [];
    this.selected = null;
    this.hovered = null;
    this.preview = null;
    this.status = "正在加载历史…";
    this.previewStatus = null;
    this.error = null;
    this.listToken = 0;
    this.previewToken = 0;
    this.scopeKey = null;
    this.wantedListKey = null;
    this.loadingKey = null;
    this.loading = false;
    this.limit = PAGE_SIZE;
    this.listScroll = ScrollHandle.new();
    this.previewScroll = ScrollHandle.new();
    this.search = InputState.new({ placeholder: "筛选历史会话…" });
    this.search.on("change", (_e, cx) => {
      this.query = this.search.value();
      if (!this.filteredSessions().some((session) => sessionKey(session) === this.selected)) {
        this.selected = null;
        this.preview = null;
        this.previewStatus = null;
        this.previewToken++;
      }
      cx.notify();
    });
    this.search.on("submit", (_e, cx) => { cx.notify(); });
    if (checking()) return;
    this.requestLoad(cx);
    cx.timer.every(500, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") this.requestLoad(cx);
        cx.notify();
      }
    });
  }

  tick(cx) {
    const space = activeSpace();
    const folder = workspaceFolder(space);
    const scope = JSON.stringify([space?.id ?? null, folder, this.provider]);
    if (scope !== this.scopeKey) {
      this.scopeKey = scope;
      this.limit = PAGE_SIZE;
      this.requestLoad(cx);
    }
  }

  listKey(space, folder) {
    return JSON.stringify([space?.id ?? null, folder, this.provider, this.limit]);
  }

  requestLoad(cx) {
    const space = activeSpace();
    const folder = workspaceFolder(space);
    this.scopeKey = JSON.stringify([space?.id ?? null, folder, this.provider]);
    const key = this.listKey(space, folder);
    this.wantedListKey = key;
    this.previewToken++;
    this.selected = null;
    this.hovered = null;
    this.preview = null;
    this.previewStatus = null;
    if (!folder) {
      this.sessions = [];
      this.status = "当前空间没有项目文件夹";
      cx.notify();
      return;
    }
    if (this.loading && this.loadingKey === key) return;
    this.sessions = [];
    this.status = "正在加载历史…";
    this.error = null;
    if (this.loading) { cx.notify(); return; }
    const token = ++this.listToken;
    const limit = this.limit;
    const provider = this.provider;
    const requestedKey = key;
    this.loading = true;
    this.loadingKey = requestedKey;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = await historyCliArgs("list", ["--cwd", folder, "--provider", provider, "--limit", String(limit)]);
        const result = await exec(args.command, args.args);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "History command failed").trim());
        const sessions = JSON.parse(result.stdout || "[]");
        if (!Array.isArray(sessions)) throw new Error("History command returned an invalid session list");
        const current = activeSpace();
        if (this.listToken !== token || this.wantedListKey !== requestedKey || this.listKey(current, workspaceFolder(current)) !== requestedKey) return;
        this.sessions = sessions;
        this.status = null;
      } catch (error) {
        if (this.listToken === token && this.wantedListKey === requestedKey) {
          this.error = String(error?.message ?? error);
          this.status = "无法加载历史";
        }
      } finally {
        if (this.listToken === token) {
          this.loading = false;
          this.loadingKey = null;
          const current = activeSpace();
          if (this.wantedListKey !== requestedKey || this.listKey(current, workspaceFolder(current)) !== requestedKey) this.requestLoad(cx);
          cx.notify();
        }
      }
    });
  }

  loadMore(cx) {
    if (this.loading || this.sessions.length < this.limit) return;
    this.limit += PAGE_SIZE;
    this.requestLoad(cx);
  }

  filteredSessions() {
    const query = this.query.toLocaleLowerCase().trim();
    if (!query) return this.sessions;
    return this.sessions.filter((session) => [session.title, session.firstMessage, session.cwd, session.provider, session.sessionRef]
      .some((value) => String(value ?? "").toLocaleLowerCase().includes(query)));
  }

  select(session, cx) {
    this.selected = sessionKey(session);
    this.hovered = null;
    this.preview = null;
    this.previewStatus = "正在读取预览…";
    this.previewScroll = ScrollHandle.new();
    const token = ++this.previewToken;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = await historyCliArgs("preview", ["--provider", session.provider, "--ref", session.sessionRef, "--turns", "8"]);
        const result = await exec(args.command, args.args);
        if (this.previewToken !== token) return;
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Preview command failed").trim());
        const preview = JSON.parse(result.stdout || "{}");
        if (!Array.isArray(preview.turns)) throw new Error("History command returned an invalid preview");
        this.preview = preview;
        this.previewStatus = preview.turns.length ? null : "没有可预览的文本";
      } catch (error) {
        if (this.previewToken !== token) return;
        this.previewStatus = `无法加载预览：${String(error?.message ?? error)}`;
      }
      cx.notify();
    });
  }

  selectedSession() {
    return this.sessions.find((session) => sessionKey(session) === this.selected) ?? null;
  }

  back(cx) {
    this.selected = null;
    this.hovered = null;
    this.preview = null;
    this.previewStatus = null;
    this.previewToken++;
    cx.notify();
  }

  openChat(session) {
    if (!session) return;
    const space = activeSpace();
    if (space?.machine) {
      notify({ title: "历史会话位于本机", body: `当前空间位于 ${space.machine}，请切换到本机空间后恢复会话。`, level: "warning" });
      return;
    }
    if (!space?.id) return;
    const folder = session.cwd || workspaceFolder(space);
    const chat = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    (async () => {
      try {
        const name = oneLine(session.title || session.provider, 48);
        const action = await stateCommand({
          key: `history:${sessionKey(session)}`,
          kind: "chat",
          chat,
          provider: session.provider,
          cwd: folder,
          sessionFile: session.sessionRef,
          title: name,
        }, { spaceId: space.id, name });
        run(action.kind, action.args);
      } catch (error) {
        notify({ title: "无法打开历史会话", body: String(error?.message ?? error), level: "error" });
      }
    })();
  }

  openTerminal(session) {
    if (!session) return;
    const space = activeSpace();
    if (space?.machine) {
      notify({ title: "历史会话位于本机", body: `当前空间位于 ${space.machine}，请切换到本机空间后恢复会话。`, level: "warning" });
      return;
    }
    if (!space?.id) return;
    const folder = session.cwd || workspaceFolder(space);
    const capturedSpace = space?.id;
    const title = oneLine(session.title || `${session.provider} resume`, 48);
    (async () => {
      try {
        const { installed, settings } = await chatConfig();
        const prefs = settings?.[session.provider] && typeof settings[session.provider] === "object" ? settings[session.provider] : {};
        const action = await stateCommand({
          key: `history:${sessionKey(session)}`,
          kind: "agent",
          provider: session.provider,
          cwd: folder,
          sessionId: session.id,
          sessionFile: session.sessionRef,
          title,
        }, {
          spaceId: capturedSpace,
          name: title,
          command: prefs.command || installed?.[session.provider] || session.provider,
          args: argvList(prefs.args),
          tui: argvList(prefs.tui),
        });
        run(action.kind, action.args);
      } catch (error) {
        notify({ title: "无法恢复终端会话", body: String(error?.message ?? error), level: "error" });
      }
    })();
  }

  render() {
    const t = theme();
    const selected = this.selectedSession();
    const filtered = this.filteredSessions();
    const activeSpaceId = activeSpace()?.id ?? "none";
    const stop = (_e, cx) => cx.stop_propagation();
    const restoreAction = (id, session, icon, label, fn, primary = false) => h_flex().id(id).h(28).min_w(0).flex_1().px(8).gap(6).items_center().justify_center().rounded(9)
      .cursor_pointer().bg(primary ? t.selected : t.raised).text_size(11.5).text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); fn(session); })
      .child(svg(icon).size(13).flex_none().text_color(primary ? t.foreground : t.muted))
      .child(div().min_w(0).truncate().child(label));
    const quickRestore = (id, session, icon, label, fn) => h_flex().id(id).size(20).flex_none().items_center().justify_center().rounded(7)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(label)
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); fn(session); })
      .child(svg(icon).size(12));
    const row = (session) => {
      const key = sessionKey(session), hovered = key === this.hovered;
      const title = session.title || session.firstMessage || "未命名会话";
      const count = session.messageCount != null && Number.isFinite(Number(session.messageCount)) ? `${Number(session.messageCount)} 条` : "";
      return h_flex().id(`history-${session.id ?? key}`).w_full().flex_none().min_w(0).px(8).py(7).gap(8).items_center().rounded(10).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          const next = on ? key : this.hovered === key ? null : this.hovered;
          if (next !== this.hovered) { this.hovered = next; cx.notify(); }
        })
        .on_click((_e, cx) => this.select(session, cx))
        .child(providerIcon(session.provider, 15, t.muted))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().w_full().min_w(0).truncate().text_size(12.3).text_color(t.foreground).child(oneLine(title, 120)))
          .child(h_flex().min_w(0).gap(4).items_center().text_size(10.5).text_color(t.muted)
            .child(div().flex_none().child(relativeTime(session.updatedAt)))
            .when(Boolean(count), (e) => e.child(div().flex_none().child(count)))))
        .when(hovered, (e) => e
          .child(quickRestore(`history-row-chat-${key}`, session, "mods/chat/icons/message.svg", "在聊天中继续", (item) => this.openChat(item)))
          .child(quickRestore(`history-row-terminal-${key}`, session, "mods/chat/icons/terminal.svg", "在终端恢复", (item) => this.openTerminal(item))));
    };
    const shell = v_flex().id(`wb-history-${activeSpaceId}`).size_full().min_w(0).min_h(0).p(8).gap(7).bg(t.chrome).text_color(t.foreground).text_size(12);
    if (selected) {
      const turns = this.preview?.turns ?? [];
      return shell
        .child(h_flex().id("history-detail-top").h(24).flex_none().items_center().gap(7)
          .child(h_flex().id("history-back").h(24).flex_none().px(5).gap(4).items_center().rounded(8).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.back(cx))
            .child(svg("mods/workspace-chrome/chevron-left.svg").size(13))
            .child(div().text_size(11.5).child("返回")))
          .child(div().flex_1())
          .child(providerIcon(selected.provider, 14, t.muted))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(relativeTime(selected.updatedAt))))
        .child(div().id("history-detail-title").w_full().min_w(0).whitespace_normal().font_semibold().text_size(15).text_color(t.foreground)
          .child(oneLine(selected.title || selected.firstMessage || "未命名会话", 160)))
        .child(h_flex().id("history-detail-actions").w_full().flex_none().gap(7)
          .child(restoreAction("history-open-chat", selected, "mods/chat/icons/message.svg", "在聊天中继续", (item) => this.openChat(item), true))
          .child(restoreAction("history-open-terminal", selected, "mods/chat/icons/terminal.svg", "在终端恢复", (item) => this.openTerminal(item))))
        .child(v_flex().id("history-turns").flex_1().min_h(0).gap(7).overflow_y_scrollbar().track_scroll(this.previewScroll)
          .when(this.previewStatus, (e) => e.child(div().p(7).text_size(11).text_color(t.dim).child(this.previewStatus)))
          .children(turns.map((turn, i) => {
            const role = turn.role === "user" ? "我" : turn.role === "assistant" ? "AI" : turn.role || "turn";
            const body = previewText(turn.text);
            const lines = body.split("\n").map((line) => div().w_full().min_w(0).whitespace_normal().child(line || "\u00a0"));
            return v_flex().id(`history-turn-${i}`).w_full().min_w(0).flex_none().gap(3).px(9).py(7).rounded(10)
              .when(turn.role === "user", (e) => e.bg(t.raised))
              .child(div().text_size(10).text_color(turn.role === "assistant" ? t.accent : t.muted).child(role))
              .child(v_flex().w_full().min_w(0).text_size(11.5).text_color(t.foreground).children(lines));
          })));
    }
    return shell
      .child(h_flex().id("history-search-row").h(28).flex_none().gap(6).items_center()
        .child(h_flex().id("history-search").h(28).flex_1().min_w(0).px(8).gap(6).items_center().rounded(9).bg(t.raised)
          .child(svg("mods/chat/icons/search.svg").size(12).text_color(t.dim))
          .child(Input.new(this.search).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
        .child(h_flex().id("history-refresh").size(24).flex_none().items_center().justify_center().rounded_full().cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("刷新历史").on_click((_e, cx) => this.requestLoad(cx)).child(svg("mods/wb-explorer/icons/refresh.svg").size(12))))
      .child(h_flex().id("history-filter-row").h(22).flex_none().gap(4).items_center()
        .children(PROVIDERS.map((item) => button(`history-provider-${item.id}`, item.label, this.provider === item.id, t, (_e, cx) => {
          if (this.provider === item.id) return;
          this.provider = item.id;
          this.limit = PAGE_SIZE;
          this.scopeKey = JSON.stringify([activeSpace()?.id ?? null, workspaceFolder(activeSpace()), this.provider]);
          this.requestLoad(cx);
        })))
        .child(div().flex_1())
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${filtered.length} 个会话`)))
      .child(v_flex().id("history-list").flex_1().min_h(0).gap(3).overflow_y_scrollbar().track_scroll(this.listScroll)
        .children(filtered.map(row))
        .when(!filtered.length, (e) => e.child(div().p(8).text_size(11).text_color(this.error ? t.ansi1 : t.dim)
          .child(this.status ?? (this.sessions.length ? "没有匹配的会话" : "没有会话"))))
        .when(this.sessions.length >= this.limit, (e) => e.child(h_flex().id("history-load-more").w_full().h(28).flex_none().items_center().justify_center().rounded(8)
          .cursor_pointer().text_size(11).text_color(this.loading ? t.dim : t.accent).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.loadMore(cx)).child(this.loading ? "正在加载…" : "加载更多历史"))));
  }
}


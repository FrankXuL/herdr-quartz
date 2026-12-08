# Quartz

A workbench for [Herdr](https://herdr.dev): every project in a rail on the left, the agents
and terminals you are running right under it, files and Git in a panel beside them, and one
search popup that matches file names and file contents. Terminals, agents, files and diffs
still share the single tab strip Herdr is built around — Quartz only rearranges the frame
around it.

![Quartz](preview.png)

It is one layout, not a patch on someone else's: `quartz` is the only layout this pack
installs. What it does not reinvent — the file editor, the Git pages, the branch and worktree
pickers, the file tree's icons — it takes from [herdr-ide](https://github.com/shanto462/herdr-ide)
(MIT) as plain mods, unchanged.

```
┌────────────────────────────────────────────────────────────────────┐
│                    ⌕  Search files in <project>…  ⌘P      master ▾  │
├───────────┬─────────────────┬──────────────────────────────────────┤
│ PROJECTS  │ 文件   Git       │  tab 1   tab 2   tab 3          + ▾   │
│ ● api     │                 ├──────────────────────────────────────┤
│   web     │  EXPLORER       │                                      │
│   infra   │  tree / changes │   terminal, agent, file or diff      │
│           │                 │                                      │
│ Agents    │                 │                        Ln 12, Col 3    │
└───────────┴─────────────────┴──────────────────────────────────────┘
```

## What it adds

- **A projects rail.** One row per Herdr space, marked with its own shape and colour and
  numbered when two spaces share a folder. It stays put when you collapse the tool panel, so
  a project is always one click away.
- **Sessions next to projects.** Herdr's own Agents view, unchanged, sits under the project
  list: same groups, same counts, same click behaviour.
- **Tool tabs where they belong.** 文件 and Git sit at the top of the panel they switch.
- **One search.** ⌘P matches file names (an empty box lists the project's recent files),
  ⌘⇧F greps the project. Both read the space's fixed project folder, so two spaces with the
  same file names never see each other's results, and pressing the other key while the popup
  is open switches its mode instead of closing it.
- **No status bar, no rules.** The panel and editor end the window; the shown file's line and
  column sit at the end of the tab strip. Panels are flat rounded surfaces with no hairline,
  and rows, chips and buttons are rounded the same way throughout.
- **Two themes.** `quartz-light` and `quartz-dark` follow the system appearance: one
  translucent surface, one accent, nothing shouting.

## Install

Requires Herdr 0.1.18 or newer on macOS. `rg` is recommended for the content search.

```sh
git clone https://github.com/FrankXuL/herdr-quartz ~/code/quartz
~/code/quartz/scripts/install-quartz.sh

herdr-app do layout.switch '{"name":"quartz"}'   # show Quartz
```

The script copies Quartz's mods (`wb-*`), the editor mods it builds on (`ide-editor`,
`ide-changes`, `ide-branches`, …), the layout, both themes and the `layout:quartz` key
bindings into `~/.config/herdr-app`. Quartz's `wb-*` mods are refreshed on reinstall;
the shared editor mods are added only when missing.

## Keys

In the `layout:quartz` section of [`keys.json`](keys.json):

| Key | Does |
| --- | --- |
| ⌘P | Search file names |
| ⌘⇧F | Search file contents |
| ⌘⇧E / ⌘⇧G | Show Files / Git in the panel |
| ⌘B | Collapse or show the tool panel |
| ⌘⇧P | Quartz's command palette |
| ⌘N | New space from a folder |
| ⌘S | Save the shown file |

## Optional integrations

Choose which pinned upstream integrations to install:

```sh
~/code/quartz/scripts/install-quartz.sh --integrations none
~/code/quartz/scripts/install-quartz.sh --integrations chat
~/code/quartz/scripts/install-quartz.sh --integrations nvim
~/code/quartz/scripts/install-quartz.sh --integrations both
```

Chat uses herdr-chat 0.7.0 and the ⌘I launcher. Nvim uses herdr-nvim 1.3.1, opens with
⌘E, and picks files with ⌘O; Quartz Explorer keeps ⌘⇧E. Chat requires Node.js 20 or newer,
`hc`, and at least one supported agent CLI (`pi`, `claude`, `codex` or `agy`) on `PATH`.

The choice is saved in `~/.config/herdr-app/quartz-integrations.json`. A reinstall without
`--integrations` keeps that choice; a fresh install starts with `none`. Quartz-scoped custom
key bindings take precedence over an integration shortcut on the same key, and the installer
prints which shortcut it skipped.

Choosing `none` removes the integrations from Quartz's layout and keys. Installed mod folders
and downloaded runtimes stay in place, so shared or separately used upstream integrations
remain available.

## What is in the pack

| Mod | What it draws |
| --- | --- |
| `wb-projects` | The projects rail |
| `wb-tools` | The 文件 / Git tabs at the top of the panel |
| `wb-titlebar` | The search field, branch and worktree pickers |
| `wb-tabs` | The tab strip, with the shown file's line and column |
| `wb-search` | The one search popup (names and contents, with replace) |
| `wb-commands` | The command palette |
| `wb-explorer`, `wb-git` | The file tree and Git panel, with rounded rows |
| `wb-agents`, `wb-pane` | Copies of Herdr's shipped Agents view and pane header, same |

`wb-explorer` and `wb-git` carry their own copy of the file-type icons. All four behave like
the panels they came from; only their rows, chips and separators are drawn to match the rest
of Quartz.

Underneath sit `ide-editor` (file tabs), `ide-changes` (compare, commit and history pages),
`ide-editor-menu`, `ide-outline`, `ide-branches`, `ide-worktrees`, `ide-spaces`, `ide-fileops`
and `ide-explorer` (icons). These are herdr-ide's mods, used as they are.

## Themes

`themes/quartz-light.json` and `themes/quartz-dark.json` are the two halves of one look.
Any other theme picked in Settings > Look still works — Quartz's shapes and spacing do not
depend on the theme.

## Making it yours

- **Launchers.** `mods/wb-tabs/config.js` adds buttons that start your agents (`claude`,
  `codex`, …) as named tabs. It is personal: keep your copy when you update.
- **Panel widths.** `layouts/quartz.json` — the three columns are `projects`,
  `sidebar-panel` and `center`.
- **Keys.** Copy any line of `layout:quartz` into your own `keys.json` and change it.

## Notes and limits

- Popups size themselves to their content in Herdr; Quartz's search list therefore has a
  fixed height rather than filling the window.
- A space shows the tabs you opened in it: Quartz has no Home page. A Home tab left by an
  earlier layout is closed while Quartz is shown, never a space's last tab.
- Herdr's own dialogs, menus and terminal selection keep Herdr's shapes.

## Credits and license

MIT, see [`LICENSE`](LICENSE).

The editor, the Git pages, the branch/worktree pickers, the outline and the file tree's icons
come from [herdr-ide](https://github.com/shanto462/herdr-ide) by shanto462, MIT, used as
mods. `wb-agents` and `wb-pane` are copies of mods that ship with Herdr.

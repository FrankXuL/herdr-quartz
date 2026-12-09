// Chat markdown links and tool cards use the same file destination shape as
// Quartz's terminal link handler: an absolute path plus optional line/column.

const windowsAbsolute = (path) => /^[A-Za-z]:[\\/]/.test(path ?? "");

function decode(path) {
  try { return decodeURIComponent(path); } catch { return path; }
}

function fileUriPath(value) {
  const rest = value.replace(/^file:/i, "");
  if (!rest.startsWith("//")) return rest || "/";
  const match = /^\/\/([^/]*)(.*)$/.exec(rest);
  if (!match) return "/";
  if (match[1] && match[1].toLowerCase() !== "localhost") return null;
  const path = match[2] || "/";
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

function absolutePath(path, cwd, home) {
  let value = path;
  if (value.startsWith("~/")) {
    if (!home) return null;
    value = `${home}/${value.slice(2)}`;
  }
  const isAbsolute = value.startsWith("/") || windowsAbsolute(value);
  if (!isAbsolute && (!cwd || !(cwd.startsWith("/") || windowsAbsolute(cwd)))) return null;

  const windows = windowsAbsolute(value) || windowsAbsolute(cwd);
  if (windows && /^[\\/]{2}/.test(value)) return null;
  const sep = windows ? "\\" : "/";
  value = value.replace(/[\\/]/g, sep);
  const base = windows ? (cwd ?? "").replace(/[\\/]/g, sep) : (cwd ?? "");
  if (value.startsWith(sep) && windows && !windowsAbsolute(value)) {
    const drive = /^[A-Za-z]:/.exec(base)?.[0] ?? "";
    return drive ? `${drive}${value}` : value;
  }
  return value.startsWith(sep) || windowsAbsolute(value)
    ? value : `${base.replace(/[\\/]$/, "")}${sep}${value}`;
}

/** Resolve a Markdown destination into an absolute file path and source position. */
export function resolveChatFileLink(value, cwd, home = null) {
  let raw = String(value ?? "").trim();
  if (raw.startsWith("<") && raw.endsWith(">")) raw = raw.slice(1, -1);
  if (!raw || /^https?:\/\//i.test(raw)) return null;

  let line = null, column = null;
  const hash = raw.indexOf("#");
  if (hash >= 0) {
    const anchor = /^L(\d+)(?:-L?\d+)?$/i.exec(raw.slice(hash + 1));
    if (anchor) line = Number(anchor[1]);
    raw = raw.slice(0, hash);
  }
  const query = raw.indexOf("?");
  if (query >= 0) raw = raw.slice(0, query);
  const position = /:(\d+)(?::(\d+))?$/.exec(raw);
  if (position) {
    line ??= Number(position[1]);
    if (position[2]) column = Number(position[2]);
    raw = raw.slice(0, position.index);
  }

  let path = raw;
  if (/^file:/i.test(path)) {
    path = fileUriPath(path);
    if (path == null) return null;
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/i.test(path) && !windowsAbsolute(path)) {
    return null;
  }
  path = decode(path);
  if (!path) return null;
  const absolute = absolutePath(path, cwd, home);
  return absolute ? { path: absolute, line, column } : null;
}

/** Resolve a tool-card path without treating a filename suffix as a line number. */
export function absoluteChatPath(path, cwd, home = null) {
  return absolutePath(String(path ?? ""), cwd, home);
}

/** Build the existing Quartz Explorer event for a Chat card/file click. */
export function quartzOpenRequest(path, line, column, { space, cwd, home, at }) {
  const absolute = absoluteChatPath(path, cwd, home);
  if (!absolute || !space?.id) return null;
  return {
    space: space.id, kind: "file", path: absolute, on: space.machine ?? null,
    ...(line != null ? { line } : {}), ...(column != null ? { column } : {}), at,
  };
}

/** Route Markdown file links to Quartz; preserve native URL opening otherwise. */
export function openChatMarkdownLink(url, context, handlers) {
  const target = resolveChatFileLink(url, context.cwd, context.home);
  if (target) return handlers.openFile(target.path, target.line, target.column);
  return handlers.openUrl(url);
}

function normalizeAbsolute(path) {
  const windows = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
  if (windows) {
    const value = path.replace(/\//g, "\\");
    const unc = /^(\\\\[^\\]+\\[^\\]+)[\\]*(.*)$/.exec(value);
    const drive = /^([A-Za-z]:)[\\]*(.*)$/.exec(value);
    const root = unc ? `${unc[1]}\\` : drive ? `${drive[1]}\\` : value.startsWith("\\") ? "\\" : "";
    const rest = unc ? unc[2] : drive ? drive[2] : root ? value.slice(root.length) : value;
    const parts = [];
    for (const part of rest.split("\\")) {
      if (!part || part === ".") continue;
      parts.push(part);
    }
    return root + parts.join("\\");
  }

  const root = path.startsWith("/") ? "/" : "";
  const parts = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    parts.push(part);
  }
  return root + parts.join("/") || root || ".";
}

// A terminal may report a relative path alongside the clicked terminal's cwd.
// The editor's file APIs expect a normalized path that can be opened without that context.
export function absolutePath(path, cwd) {
  if (!path) return null;
  if (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) return normalizeAbsolute(path);
  if (!cwd) return null;
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? "\\" : "/";
  return normalizeAbsolute(`${cwd}${separator}${path}`);
}

// Herdr exposes file: OSC 8 targets as file links, but a URI can have no path or
// coordinates in the native LinkClick. Keep the URI fallback deliberately local.
export function localFileUriCandidates(raw) {
  if (typeof raw !== "string" || !/^file:/i.test(raw)) return null;
  let uri;
  try { uri = new URL(raw); } catch { return null; }
  const parts = /^file:\/\/([^/?#]*)(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/i.exec(raw);
  if (uri.protocol !== "file:" || !parts || (parts[1] && parts[1].toLowerCase() !== "localhost")
    || parts[3] !== undefined) return null;

  let path;
  try { path = (parts[2] ?? "").split("/").map(decodeURIComponent).join("/"); } catch { return null; }
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) return null;

  let fragment;
  try { fragment = parts[4] === undefined ? "" : decodeURIComponent(parts[4]); } catch { return null; }
  const anchorLine = /^L(\d+)(?:-(?:L)?\d+)?$/i.exec(fragment);
  if (parts[4] !== undefined && !anchorLine) return null;
  if (anchorLine) return [{ path, line: Number(anchorLine[1]), literalSuffix: false }];

  const suffix = /:(\d+)(?::(\d+))?$/.exec(path);
  if (!suffix) return [{ path, literalSuffix: false }];
  return [
    { path, literalSuffix: true },
    {
      path: path.slice(0, -suffix[0].length),
      line: Number(suffix[1]),
      ...(suffix[2] ? { column: Number(suffix[2]) } : {}),
      literalSuffix: false,
    },
  ];
}

export function fileOpenRequest(link, source, at, overrides = {}) {
  if (link?.kind !== "file") return null;
  const targetPath = "path" in overrides ? overrides.path : link.path;
  const line = "line" in overrides ? overrides.line : link.line;
  const column = "column" in overrides ? overrides.column : link.column;
  const path = absolutePath(targetPath, source.cwd);
  if (!path) return null;
  return {
    space: source.space,
    kind: "file",
    path,
    on: source.machine ?? null,
    ...(line == null ? {} : { line }),
    ...(column == null ? {} : { column }),
    at,
  };
}

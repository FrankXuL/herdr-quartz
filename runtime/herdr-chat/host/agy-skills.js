export const AGY_EXTENSION_COMMANDS = new Set([
  "compact",
  "clear",
  "exit",
  "quit",
  "help",
  "status",
  "model",
  "mode",
  "resume",
  "new",
  "reload",
  "tui",
  "mcp",
  "settings",
  "changelog",
  "login",
  "logout",
  "version",
  "undo",
  "branch",
  "effort",
  "diff",
]);

/**
 * Normalize Antigravity ACP `available_commands_update` entries for `herdr-chat`.
 * Pure non-skill commands stay `source: "extension"`; skills and prompt slash
 * commands get `source: "skill"` and duplicates are collapsed by name.
 */
export function normalizeAgyCommands(rawCommands) {
  if (!Array.isArray(rawCommands)) return [];
  const entries = [];
  const byName = new Map();

  for (const item of rawCommands) {
    if (typeof item?.name !== "string") continue;
    const name = item.name.trim().replace(/^\/+/, "");
    if (!name) continue;
    const description = typeof item.description === "string" ? item.description.trim() : "";
    const source = AGY_EXTENSION_COMMANDS.has(name) ? "extension" : "skill";
    const normalized = { name, description, source };
    const existingIndex = byName.get(name);
    if (existingIndex === undefined) {
      byName.set(name, entries.length);
      entries.push(normalized);
      continue;
    }

    const existing = entries[existingIndex];
    const nextSource = existing.source === "skill" || normalized.source === "skill" ? "skill" : "extension";
    const nextDescription = normalized.description || existing.description;
    entries[existingIndex] = {
      name,
      description: nextDescription,
      source: nextSource,
    };
  }

  return entries;
}

const FILE_TOOL_VERBS = { read: "Read", edit: "Edit", write: "Write" };

function toolTitle(it) {
  const detail = it.detail ?? {};
  if (detail.type === "agent") return detail.description || it.title || it.name || "";
  const verb = FILE_TOOL_VERBS[detail.type];
  if (verb && detail.path) {
    const path = String(detail.path);
    const pathName = path.replace(/\\/g, "/").split("/").at(-1) ?? "";
    const titleName = String(it.title ?? "").replace(/^\S+\s+/, "").replace(/\\/g, "/").split("/").at(-1) ?? "";
    const suffix = pathName && titleName.startsWith(pathName) ? titleName.slice(pathName.length) : "";
    return `${verb} ${path}${suffix}`;
  }
  return it.title || it.name || "";
}

function toolOutput(it, full) {
  return full?.get(it.id) ?? it.output ?? "";
}

function locationFor(item, byId, visibleItems) {
  const ancestors = [];
  let parent = item.parent ? byId.get(item.parent) : null;
  while (parent) {
    ancestors.push(parent);
    parent = parent.parent ? byId.get(parent.parent) : null;
  }
  ancestors.reverse();
  const root = ancestors[0] ?? item;
  const location = visibleItems.get(root.id);
  if (!location) return null;

  const expandKeys = location.row.kind === "group" ? [location.row.id] : [];
  for (const ancestor of ancestors) expandKeys.push(`kids:${ancestor.id}`);
  return { ...location, expandKeys };
}

function addOccurrences(matches, query, item, field, value, location) {
  if (!value || !location) return;
  const lowered = value.toLowerCase();
  let offset = 0;
  while ((offset = lowered.indexOf(query, offset)) !== -1) {
    const expandKeys = location ? [...location.expandKeys] : [];
    if ((field === "output" && item.kind === "tool") || (field === "text" && item.kind === "thinking")) {
      expandKeys.push(item.id);
    }
    matches.push({
      itemId: item.id,
      rowId: location?.row.id ?? null,
      rowIndex: location?.rowIndex ?? -1,
      expandKeys,
      field,
      offset,
    });
    offset += query.length;
  }
}

// Search the current timeline data and locate each occurrence at its drawn row.
// `rows` is the current result from rows.js buildRows().
export function findMatches(query, items, rows, full = null) {
  const needle = String(query ?? "").toLowerCase();
  if (!needle) return [];

  const visibleItems = new Map();
  rows.forEach((row, rowIndex) => {
    if (row.kind === "group") {
      for (const item of row.items) visibleItems.set(item.id, { row, rowIndex });
    } else if (row.kind === "item") {
      visibleItems.set(row.item.id, { row, rowIndex });
    }
  });
  const byId = new Map(items.map((item) => [item.id, item]));

  const matches = [];
  for (const item of items) {
    const location = locationFor(item, byId, visibleItems);
    if (item.kind === "user" || item.kind === "assistant" || item.kind === "thinking") {
      addOccurrences(matches, needle, item, "text", item.text ?? "", location);
    } else if (item.kind === "tool") {
      addOccurrences(matches, needle, item, "title", toolTitle(item), location);
      addOccurrences(matches, needle, item, "output", toolOutput(item, full), location);
    }
  }
  return matches;
}

// Move the selected hit one step and wrap at either end. No hits clears selection.
export function stepMatch(matches, index, direction) {
  if (!matches.length) return -1;
  if (index < 0 || index >= matches.length) return direction < 0 ? matches.length - 1 : 0;
  return (index + (direction < 0 ? -1 : 1) + matches.length) % matches.length;
}

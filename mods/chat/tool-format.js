// Pure tool-call formatting for the timeline's reading hierarchy (Monocode's
// tools.rs / phases.rs spirit): shell chains collapse to a few short chips,
// searches break into compact pattern capsules, file tools become a verb plus
// the path they touched, and an agent card's subrow gets one semantic line.
//
// No GPUI imports: cards.js draws what these return, and the unit tests call
// them directly.

const COMMAND_NOISE = new Set(["cd", "pwd", "echo", "printf", "true", "false", "sleep", "clear", ":"]);

// `&&`, `||`, `|`, `;` and newlines separate one shell chain's steps. This is a
// display split, not a shell parser: quoting is left alone on purpose.
const STEP_SEPARATOR = /&&|\|\||;|\n|\|/;
const PATTERN_SEPARATOR = /\s*\|\s*|\n+/;

const FILE_VERBS = { read: "Read", edit: "Edit", write: "Write" };

const firstToken = (step) => String(step ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";

const lastSegment = (path) => String(path ?? "").replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? String(path ?? "");

// The steps of a chained shell command, in order, trimmed.
export function shellSteps(command) {
  return String(command ?? "").split(STEP_SEPARATOR).map((step) => step.trim()).filter(Boolean);
}

// A noise step is scaffolding (`cd`, `pwd`, `echo`…), not work worth a chip.
export function isNoiseStep(step) {
  return COMMAND_NOISE.has(firstToken(step)) || firstToken(step) === "";
}

// "git status --short" → "git status": drop option tokens so a chip stays short.
export function stepLabel(step) {
  const kept = [];
  for (const token of String(step ?? "").replace(/\s+/g, " ").trim().split(" ")) {
    if (!token || token.startsWith("-")) continue;
    kept.push(token);
  }
  return kept.join(" ").slice(0, 80);
}

// The chips a chained command deserves: noise filtered, de-duplicated, at most
// `max` shown, with the rest counted. `all` keeps every chip for tests and tooltips.
export function commandChips(command, max = 3) {
  const all = [];
  const seen = new Set();
  for (const step of shellSteps(command)) {
    if (isNoiseStep(step)) continue;
    const label = stepLabel(step);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    all.push(label);
  }
  const chips = all.slice(0, Math.max(0, max));
  return { chips, more: Math.max(0, all.length - chips.length), all };
}

// The patterns a search ran: `a|b` and newline-separated patterns split into
// their own capsules; a bare path search falls back to the folder name.
export function searchPatterns(detail) {
  const raw = detail?.query ?? detail?.pattern ?? "";
  const patterns = String(raw).split(PATTERN_SEPARATOR).map((p) => p.trim()).filter(Boolean);
  if (!patterns.length && detail?.path) patterns.push(lastSegment(detail.path));
  return patterns;
}

// At most `max` search capsules, plus how many were folded away.
export function searchChips(detail, max = 2) {
  const all = searchPatterns(detail);
  const chips = all.slice(0, Math.max(0, max));
  return { chips, more: Math.max(0, all.length - chips.length), all };
}

// A file tool's target: the verb to show and the path to make clickable. The
// line suffix (and the click handler) stay in cards.js, which owns `lineOf`.
export function fileTarget(detail) {
  const verb = FILE_VERBS[detail?.type];
  if (!verb || !detail?.path) return null;
  return {
    verb,
    path: String(detail.path),
    added: detail.added ?? null,
    removed: detail.removed ?? null,
  };
}

// One semantic line for an agent card's subrow: what the step actually did,
// preferring the same chips the tool rows use.
export function latestActionLabel(it, detail) {
  const d = detail ?? {};
  if (d.type === "bash") {
    const { chips } = commandChips(d.command || it?.title, 1);
    return chips[0] ? `$ ${chips[0]}` : "Running a command";
  }
  if (d.type === "search") {
    const { chips } = searchChips(d, 1);
    return chips[0] ? `Search ${chips[0]}` : "Searching";
  }
  if (FILE_VERBS[d.type] && d.path) return `${FILE_VERBS[d.type]} ${lastSegment(d.path)}`;
  if (d.type === "web") return d.url ? `Fetch ${String(d.url).replace(/^https?:\/\//, "")}` : "Web";
  if (d.type === "agent") return d.description || it?.title || it?.name || "Agent";
  return it?.title || it?.name || d.tool || "Tool";
}

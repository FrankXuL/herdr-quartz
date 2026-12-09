// Quartz owns this handler so its editor path works without changing ide-editor,
// which remains the handler for the separate ide layout.
import { exec, setShared, shared } from "herdr";
import { absolutePath, fileOpenRequest, localFileUriCandidates } from "./request.js";

const inspectPath = async (path, on) => {
  const result = await exec("sh", ["-c", 'if [ -f "$1" ]; then printf f; elif [ -d "$1" ]; then printf d; fi', "link", path], { on }).catch(() => null);
  return result?.stdout?.trim() ?? "";
};

export async function handleLink({ link, source }) {
  if (shared("layout") !== "quartz" || link.kind !== "file") return "pass";

  let path = link.path;
  let line = link.line;
  let column = link.column;
  let what;
  if (typeof link.raw === "string" && /^file:/i.test(link.raw)) {
    // A file URI belongs to the local app only when it came from a local
    // terminal and has no remote URI authority.
    if (source.machine != null) return "pass";
    const candidates = localFileUriCandidates(link.raw);
    if (!candidates) return "pass";
    let found = null;
    for (const candidate of candidates) {
      const candidatePath = absolutePath(candidate.path, source.cwd);
      if (!candidatePath) continue;
      const kind = await inspectPath(candidatePath, null);
      if (kind === "f" || kind === "d") {
        found = { path: candidatePath, kind, candidate };
        break;
      }
    }
    if (!found) return "pass";
    path = found.path;
    what = found.kind;
    if (found.candidate.literalSuffix) {
      // A real file named `name:12` is a filename, not a diagnostic suffix.
      line = undefined;
      column = undefined;
    } else {
      line = link.line ?? found.candidate.line;
      column = link.column ?? found.candidate.column;
    }
  } else {
    if (!link.path) return "pass";
    path = absolutePath(link.path, source.cwd);
    if (!path) return "pass";
    what = await inspectPath(path, source.machine ?? null);
  }
  const request = fileOpenRequest(link, source, `${Date.now()}-${Math.random()}`, { path, line, column });
  if (!request) return "pass";

  if (what === "d") {
    setShared("ide.reveal", { path: request.path + "/", at: request.at });
    return "pass";
  }
  if (what !== "f") return "pass";

  setShared("ide.open", request);
  return "handled";
}

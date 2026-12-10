import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function canonicalCwd(cwd) {
  try { return realpathSync(cwd); } catch { return cwd; }
}

/** Match MyFlicker's project-directory slug for a working directory. */
export function myflickerProjectSlug(cwd) {
  if (typeof cwd !== "string" || !cwd) throw new TypeError("cwd must be a non-empty string");
  const canonical = canonicalCwd(cwd);
  const slug = canonical
    .replace(/^\/+|\/+$/g, "")
    .replace(/[^a-zA-Z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  if (slug.length <= 80) return slug;
  const suffix = createHash("sha1").update(canonical).digest("hex").slice(0, 8);
  return `${slug.slice(0, 80)}-${suffix}`;
}

/** Resolve the configured MyFlicker projects directory. */
export function myflickerProjectsRoot({
  home = os.homedir(),
  configHome = process.env.TAKUMI_CONFIG_HOME,
  rootDir,
} = {}) {
  if (typeof configHome === "string" && configHome) return path.resolve(configHome, "projects");
  if (typeof rootDir !== "string" || !rootDir) throw new TypeError("rootDir must be a non-empty string");
  return path.resolve(home, rootDir);
}

/** Return the primary project root followed by configured app-local aliases. */
export function myflickerProjectsRoots({ alternateRootDirs = [], ...options } = {}) {
  if (!Array.isArray(alternateRootDirs) || alternateRootDirs.some((rootDir) => typeof rootDir !== "string" || !rootDir)) {
    throw new TypeError("alternateRootDirs must contain non-empty strings");
  }
  const configHome = options.configHome === undefined ? process.env.TAKUMI_CONFIG_HOME : options.configHome;
  if (typeof configHome === "string" && configHome) {
    return [myflickerProjectsRoot({ ...options, configHome })];
  }
  return [...new Set([options.rootDir, ...alternateRootDirs].map((rootDir) => myflickerProjectsRoot({ ...options, rootDir })))];
}

export function myflickerProjectDir(cwd, options) {
  return path.join(myflickerProjectsRoot(options), myflickerProjectSlug(cwd));
}

/** Return the cwd's project directory under the primary and alternate roots. */
export function myflickerProjectDirs(cwd, options) {
  const slug = myflickerProjectSlug(cwd);
  return myflickerProjectsRoots(options).map((root) => path.join(root, slug));
}

export function myflickerSessionFile(cwd, sessionId, options) {
  if (typeof sessionId !== "string" || !sessionId) throw new TypeError("sessionId must be a non-empty string");
  return path.join(myflickerProjectDir(cwd, options), `${sessionId}.jsonl`);
}

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import path from "node:path";

test("MyFlicker session paths use its cwd slug and config-home root", async () => {
  const {
    myflickerProjectSlug,
    myflickerProjectsRoot,
    myflickerProjectsRoots,
    myflickerProjectDir,
    myflickerProjectDirs,
    myflickerSessionFile,
  } = await import("../runtime/providers/history-paths.mjs");
  const cwd = "/workspace/My Project";
  const slug = "workspace-my-project";
  const options = { home: "/test-home", configHome: null, rootDir: ".myflicker/projects" };

  assert.equal(myflickerProjectSlug(cwd), slug);
  assert.equal(myflickerProjectsRoot(options), path.join(options.home, ".myflicker", "projects"));
  assert.equal(myflickerProjectsRoot({ ...options, configHome: "/test-config" }), path.join("/test-config", "projects"));
  assert.equal(myflickerProjectDir(cwd, options), path.join(options.home, ".myflicker", "projects", slug));
  assert.equal(myflickerProjectDir(cwd, { ...options, configHome: "/test-config" }), path.join("/test-config", "projects", slug));
  assert.equal(myflickerSessionFile(cwd, "session-id", options), path.join(options.home, ".myflicker", "projects", slug, "session-id.jsonl"));
  assert.equal(myflickerSessionFile(cwd, "session-id", { ...options, configHome: "/test-config" }), path.join("/test-config", "projects", slug, "session-id.jsonl"));
});

test("TAKUMI_CONFIG_HOME selects only its projects directory; unset env keeps deduplicated app roots", async () => {
  const {
    myflickerProjectSlug,
    myflickerProjectsRoots,
    myflickerProjectDirs,
  } = await import("../runtime/providers/history-paths.mjs");
  const cwd = "/workspace/My Project";
  const slug = myflickerProjectSlug(cwd);
  const options = {
    home: "/test-home",
    configHome: null,
    rootDir: ".myflicker/projects",
    alternateRootDirs: [".codeflicker/projects", ".myflicker/projects"],
  };

  assert.deepEqual(myflickerProjectsRoots(options), [
    path.join("/test-home", ".myflicker", "projects"),
    path.join("/test-home", ".codeflicker", "projects"),
  ]);
  assert.deepEqual(myflickerProjectsRoots({ ...options, alternateRootDirs: [".myflicker/projects"] }), [
    path.join("/test-home", ".myflicker", "projects"),
  ], "duplicate roots collapse while keeping the primary root");

  const configuredRoot = path.join("/test-config", "projects");
  assert.deepEqual(myflickerProjectsRoots({ ...options, configHome: "/test-config" }), [configuredRoot]);
  assert.deepEqual(myflickerProjectDirs(cwd, { ...options, configHome: "/test-config" }), [path.join(configuredRoot, slug)]);

  const previousConfigHome = process.env.TAKUMI_CONFIG_HOME;
  process.env.TAKUMI_CONFIG_HOME = "/test-config-from-env";
  try {
    const envRoot = path.join("/test-config-from-env", "projects");
    const withoutConfigHome = {
      home: options.home,
      rootDir: options.rootDir,
      alternateRootDirs: options.alternateRootDirs,
    };
    assert.deepEqual(myflickerProjectsRoots(withoutConfigHome), [envRoot]);
    assert.deepEqual(myflickerProjectDirs(cwd, withoutConfigHome), [path.join(envRoot, slug)]);
  } finally {
    if (previousConfigHome === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfigHome;
  }
});

test("long MyFlicker cwd slugs append the CLI's SHA-1 suffix", async () => {
  const { myflickerProjectSlug } = await import("../runtime/providers/history-paths.mjs");
  const cwd = `/project/${"long-name/".repeat(12)}tail`;
  const cleaned = cwd.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const suffix = createHash("sha1").update(cwd).digest("hex").slice(0, 8);

  assert.equal(myflickerProjectSlug(cwd), `${cleaned.slice(0, 80)}-${suffix}`);
});

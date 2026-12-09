import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../mods/wb-session-restore/launch-cwd.mjs", import.meta.url));

test("cwd launcher starts argv in the exact saved directory without shell quoting", () => {
  const cwd = mkdtempSync(join(tmpdir(), "herdr restore 'cwd' "));
  try {
    const script = "process.stdout.write(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1)}))";
    const argv = ["literal ; $HOME 'quote' && echo not-a-command", "two words"];
    const result = spawnSync(process.execPath, ["--no-warnings", launcher, cwd, "--", process.execPath, "-e", script, ...argv], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { cwd: realpathSync(cwd), args: argv });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("cwd launcher falls back to HOME when the saved directory is missing", () => {
  const home = mkdtempSync(join(tmpdir(), "herdr restore fallback home "));
  const missing = join(home, "deleted-project");
  try {
    const script = "process.stdout.write(JSON.stringify({cwd:process.cwd()}))";
    const result = spawnSync(process.execPath, ["--no-warnings", launcher, missing, "--", process.execPath, "-e", script], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { cwd: realpathSync(home) });
    assert.equal(result.stderr, "launch-cwd: saved working directory is missing; using the home directory\n");
    assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cwd launcher preserves non-ENOENT chdir errors", () => {
  const home = mkdtempSync(join(tmpdir(), "herdr restore cwd errors "));
  const file = join(home, "not-a-directory");
  try {
    writeFileSync(file, "fixture");
    const result = spawnSync(process.execPath, ["--no-warnings", launcher, file, "--", process.execPath, "-e", ""], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 10_000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ENOTDIR/);
    assert.doesNotMatch(result.stderr, /using the home directory/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

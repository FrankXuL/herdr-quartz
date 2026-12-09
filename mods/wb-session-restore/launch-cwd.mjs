import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { delimiter, isAbsolute, join, sep, win32 } from "node:path";

function resolveExecutable(file) {
  if (isAbsolute(file) || file.includes(sep) || (sep !== win32.sep && file.includes(win32.sep))) return file;
  for (const directory of String(process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory || process.cwd(), file);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {}
  }
  return file;
}

function fallbackShell() {
  return process.platform === "win32"
    ? process.env.ComSpec || "cmd.exe"
    : process.env.SHELL || "/bin/sh";
}

function run(command, args) {
  const child = spawn(command, args, { stdio: "inherit", env: process.env, windowsHide: true });
  child.once("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 127;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = signal ? 128 + (osConstants.signals[signal] ?? 1) : code ?? 1;
  });
}

const [cwd, separator, ...requested] = process.argv.slice(2);
if (!cwd || separator !== "--") throw new Error("Expected: launch-cwd.mjs <cwd> -- [command ...]");
try {
  process.chdir(cwd);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  process.stderr.write("launch-cwd: saved working directory is missing; using the home directory\n");
  process.chdir(homedir());
}

const command = requested[0] ?? fallbackShell();
const args = requested.slice(1);
const executable = resolveExecutable(command);

// execve keeps the terminal's foreground process, TTY and signal behavior
// attached to the requested program. Older Node versions and Windows use the
// inherited-stdio child fallback below.
if (typeof process.execve === "function" && process.platform !== "win32") {
  process.execve(executable, [command, ...args], process.env);
} else {
  run(command, args);
}

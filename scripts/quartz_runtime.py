"""Provision Quartz's built-in Chat runtime/providers and optional Nvim runtime.

Chat is vendored directly inside this repository (`runtime/herdr-chat/` and
`mods/{chat,new-chat,chat-menu}/`) so it installs offline without external
tarballs or patches. Nvim remains an optional pinned upstream download.

Public entry point: ``ensure_runtime(app_home, selected, repo_root=None)`` where
``selected`` may contain ``"chat"`` and/or ``"nvim"``. Set ``QUARTZ_RUNTIME_CACHE``
to a directory containing ``nvim/<archive>`` for offline Nvim installs. If the
app has no supported stock menu, the pinned Herdr menu fallback is cached as
``herdr-app/0.1.18/menu-main.js``. ``QUARTZ_RUNTIME_OFFLINE=1`` disables network
fallback while accepting valid cache files.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import shlex
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path, PurePosixPath


CHAT_VERSION = "0.7.0"

NVIM_VERSION = "1.3.1"
NVIM_RELEASES = {
    ("darwin", "aarch64"): (
        "herdr-nvim-app-aarch64-apple-darwin.tar.gz",
        "8789767c97dcaec15e040e78ad92703bc5a8b6083318f60b5f05e25356143880",
    ),
    ("darwin", "x86_64"): (
        "herdr-nvim-app-x86_64-apple-darwin.tar.gz",
        "4f93d9ad70377ac799ccf02ea49a631cb3c0af403e172799b2bd8d1c8b3ab309",
    ),
    ("linux", "aarch64"): (
        "herdr-nvim-app-aarch64-unknown-linux-gnu.tar.gz",
        "5b043b510c10d3f868885547e8a5bff6cea9e31694e0f3fdeef47b1e32cf5720",
    ),
    ("linux", "x86_64"): (
        "herdr-nvim-app-x86_64-unknown-linux-gnu.tar.gz",
        "561b97ab8299f9c27cc5e71445966075950d2327950208be5e659bf426aa10cf",
    ),
}

MENU_BASE_VERSION = "0.1.18"
MENU_BASE_URL = (
    "https://raw.githubusercontent.com/herdrdev/herdr-app/"
    f"v{MENU_BASE_VERSION}/defaults/mods/menu/main.js"
)
MENU_BASE_SHA256 = "2f3519ba1584cd316a7557c39e27c5be404647291b80b994994e927b00c27e1e"
MAX_MENU_BASE_BYTES = 256 * 1024

NVIM_MARK = "# Written by herdr-nvim's herdr-app/install.sh"
CHAT_MARK = ".herdr-chat"
NVIM_MOD_MARK = ".herdr-nvim"
RUNTIME_MARK = ".quartz-runtime.json"
MAX_ARCHIVE_BYTES = 128 * 1024 * 1024

IGNORED_MOD_FILES = {"jsconfig.json", ".DS_Store", CHAT_MARK}
IGNORED_MOD_SUFFIXES = (".d.ts", ".error")


class RuntimeProvisionError(RuntimeError):
    """A runtime could not be verified or installed safely."""


@dataclass(frozen=True)
class Asset:
    feature: str
    filename: str
    url: str
    sha256: str


@dataclass
class ModInstall:
    name: str
    staged: Path
    destination: Path
    marker: str


def _default_repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def _arch_name() -> str:
    machine = platform.machine().lower()
    if machine in {"arm64", "aarch64"}:
        return "aarch64"
    if machine in {"amd64", "x86_64"}:
        return "x86_64"
    return machine


def _nvim_asset() -> Asset:
    system = sys.platform
    if system.startswith("darwin"):
        os_name = "darwin"
    elif system.startswith("linux"):
        os_name = "linux"
    else:
        raise RuntimeProvisionError(
            f"herdr-nvim {NVIM_VERSION} has no desktop bundle for {system}; "
            "choose none"
        )
    filename, digest = NVIM_RELEASES.get((os_name, _arch_name()), ("", ""))
    if not filename:
        raise RuntimeProvisionError(
            f"herdr-nvim {NVIM_VERSION} has no desktop bundle for {system}/{_arch_name()}"
        )
    return Asset(
        "nvim",
        filename,
        f"https://github.com/ChmaraX/herdr-nvim/releases/download/v{NVIM_VERSION}/{filename}",
        digest,
    )


def _cache_root() -> Path:
    configured = os.environ.get("QUARTZ_RUNTIME_CACHE")
    if configured:
        return Path(configured).expanduser()
    base = os.environ.get("XDG_CACHE_HOME")
    if base:
        return Path(base).expanduser() / "herdr-quartz" / "releases"
    return Path.home() / ".cache" / "herdr-quartz" / "releases"


def _offline() -> bool:
    return os.environ.get("QUARTZ_RUNTIME_OFFLINE", "").lower() in {"1", "true", "yes", "on"}


def _digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def _asset_paths(cache: Path, asset: Asset) -> list[Path]:
    return [cache / asset.feature / asset.filename, cache / asset.filename]


def _download_asset(asset: Asset, cache: Path) -> Path:
    paths = _asset_paths(cache, asset)
    for path in paths:
        if path.is_file() and _digest(path) == asset.sha256:
            return path

    bad = next((p for p in paths if p.exists()), None)
    if _offline():
        if bad:
            raise RuntimeProvisionError(f"cached {bad} does not match its pinned SHA-256")
        raise RuntimeProvisionError(
            f"offline mode: no cached {asset.filename} at {paths[0]}"
        )

    destination = paths[0]
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary_name = tempfile.mkstemp(prefix=f".{asset.filename}.", suffix=".part", dir=destination.parent)
        temporary = Path(temporary_name)
        try:
            h = hashlib.sha256()
            with os.fdopen(fd, "wb") as output, urllib.request.urlopen(asset.url, timeout=60) as response:
                length = response.headers.get("Content-Length")
                if length and int(length) > MAX_ARCHIVE_BYTES:
                    raise RuntimeProvisionError(f"{asset.filename} is unexpectedly large")
                total = 0
                while True:
                    block = response.read(1024 * 1024)
                    if not block:
                        break
                    total += len(block)
                    if total > MAX_ARCHIVE_BYTES:
                        raise RuntimeProvisionError(f"{asset.filename} is unexpectedly large")
                    h.update(block)
                    output.write(block)
            if h.hexdigest() != asset.sha256:
                raise RuntimeProvisionError(f"downloaded {asset.filename} failed its pinned SHA-256")
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)
    except RuntimeProvisionError:
        raise
    except (OSError, urllib.error.URLError, ValueError) as exc:
        raise RuntimeProvisionError(f"could not download {asset.filename}: {exc}") from exc
    return destination


def _safe_extract(archive: Path, destination: Path) -> None:
    """Extract regular files and directories only, rejecting unsafe tar paths."""
    destination.mkdir(parents=True, exist_ok=True)
    total = 0
    try:
        with tarfile.open(archive, "r:gz") as tar:
            members = tar.getmembers()
            for member in members:
                name = member.name
                pure = PurePosixPath(name)
                if not name or pure.is_absolute() or ".." in pure.parts or "\\" in name:
                    raise RuntimeProvisionError(f"unsafe path in {archive.name}: {name!r}")
                if member.issym() or member.islnk() or not (member.isdir() or member.isfile()):
                    raise RuntimeProvisionError(f"unsupported entry in {archive.name}: {name!r}")
                if member.isfile():
                    total += member.size
                    if total > MAX_ARCHIVE_BYTES:
                        raise RuntimeProvisionError(f"{archive.name} expands beyond the safe size limit")

            for member in members:
                parts = PurePosixPath(member.name).parts
                if not parts or parts == (".",):
                    continue
                target = destination.joinpath(*parts)
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                source = tar.extractfile(member)
                if source is None:
                    raise RuntimeProvisionError(f"could not read {member.name} from {archive.name}")
                with source, target.open("xb") as output:
                    shutil.copyfileobj(source, output)
                os.chmod(target, 0o755 if member.mode & 0o111 else 0o644)
    except RuntimeProvisionError:
        raise
    except (OSError, tarfile.TarError) as exc:
        raise RuntimeProvisionError(f"could not unpack {archive.name}: {exc}") from exc


def _nvim_release_root(extracted: Path, asset: Asset) -> Path:
    roots = [p for p in extracted.iterdir() if p.is_dir()]
    if len(roots) != 1:
        raise RuntimeProvisionError(f"{asset.filename} does not have one release root")
    root = roots[0]
    if not (root / "bin" / "herdr-nvim").is_file():
        raise RuntimeProvisionError(f"{asset.filename} is missing the Nvim host binary")
    if not (root / "lua").is_dir() or not (root / "plugin" / "herdr-nvim.lua").is_file():
        raise RuntimeProvisionError(f"{asset.filename} is missing the Nvim runtime files")
    if not (root / "herdr-app" / "mods" / "herdr-nvim" / "mod.json").is_file():
        raise RuntimeProvisionError(f"{asset.filename} is missing the Nvim app mod")
    return root


def _same_tree(left: Path, right: Path, ignore: set[str] | None = None) -> bool:
    ignored = ignore or set()
    if not left.is_dir() or not right.is_dir():
        return False

    def files(root: Path) -> set[str]:
        return {
            p.relative_to(root).as_posix()
            for p in root.rglob("*")
            if p.is_file()
            and p.relative_to(root).as_posix() not in ignored
            and p.name != ".DS_Store"
        }

    left_files, right_files = files(left), files(right)
    if left_files != right_files:
        return False
    return all((left / name).read_bytes() == (right / name).read_bytes() for name in left_files)


def _data_home() -> Path:
    configured = os.environ.get("XDG_DATA_HOME")
    if configured and Path(configured).is_absolute():
        return Path(configured).expanduser()
    return Path.home() / ".local" / "share"


def _stage_tree(source: Path, parent: Path, prefix: str, extra_ignore: set[str] | None = None) -> Path:
    parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=f".{prefix}.new.", dir=parent))
    ignored_names = IGNORED_MOD_FILES | (extra_ignore or set())

    def _ignore(_dir: str, names: list[str]) -> set[str]:
        return {
            name
            for name in names
            if name in ignored_names or any(name.endswith(suffix) for suffix in IGNORED_MOD_SUFFIXES)
        }

    try:
        shutil.copytree(source, stage, dirs_exist_ok=True, ignore=_ignore)
    except OSError:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    return stage


def _chat_runtime(source: Path, data_home: Path) -> Path:
    if not (source / "host" / "main.js").is_file() or not (source / "bin" / "herdr-chat-host").is_file():
        raise RuntimeProvisionError(f"bundled Chat runtime is missing host files at {source}")
    base = data_home / "herdr-chat"
    preferred = base / "quartz"
    base.mkdir(parents=True, exist_ok=True)

    if preferred.is_dir() and not preferred.is_symlink() and _same_tree(preferred, source, {RUNTIME_MARK}):
        return preferred

    staged = _stage_tree(source, base, "chat-quartz")
    try:
        for script in (staged / "bin").iterdir():
            if script.is_file():
                os.chmod(script, 0o644 if script.suffix == ".mjs" else 0o755)
        (staged / RUNTIME_MARK).write_text(
            json.dumps({"feature": "chat", "version": CHAT_VERSION, "source": "bundled"}) + "\n",
            encoding="utf-8",
        )
        backup = None
        if preferred.exists() or preferred.is_symlink():
            backup = base / f".quartz.old.{os.getpid()}"
            if backup.exists():
                shutil.rmtree(backup)
            preferred.rename(backup)
        try:
            staged.rename(preferred)
        except OSError:
            if backup is not None and backup.exists():
                backup.rename(preferred)
            raise
        if backup is not None and backup.exists():
            shutil.rmtree(backup)
        return preferred
    except Exception:
        shutil.rmtree(staged, ignore_errors=True)
        raise


def _install_provider_registry(source: Path, app_home: Path, node: str) -> tuple[Path, list[dict[str, object]]]:
    """Refresh Quartz's shared provider definitions without touching user providers.json."""
    destination = app_home / "data" / "quartz" / "providers"
    destination.mkdir(parents=True, exist_ok=True)
    files = ("builtin.json", "registry.mjs", "history-paths.mjs")
    missing = [name for name in files if not (source / name).is_file()]
    if missing:
        raise RuntimeProvisionError(
            f"provider registry bundle is missing {', '.join(missing)} at {source}"
        )

    staged = Path(tempfile.mkdtemp(prefix=".providers.new.", dir=destination.parent))
    try:
        for name in files:
            shutil.copy2(source / name, staged / name)
        for name in files:
            os.replace(staged / name, destination / name)
    except OSError as exc:
        raise RuntimeProvisionError(f"could not install provider registry: {exc}") from exc
    finally:
        shutil.rmtree(staged, ignore_errors=True)

    custom_file = app_home / "data" / "quartz" / "providers.json"
    if custom_file.is_file():
        try:
            checked = subprocess.run(
                [node, str(destination / "registry.mjs"), "providers", "--app-home", str(app_home)],
                capture_output=True,
                text=True,
                env={**os.environ, "HERDR_APP_HOME": str(app_home)},
                timeout=15,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise RuntimeProvisionError(f"could not validate provider registry: {exc}") from exc
        if checked.returncode != 0:
            detail = (checked.stderr or checked.stdout).strip()
            raise RuntimeProvisionError(f"provider registry is invalid: {detail or 'unknown error'}")
        try:
            providers = json.loads(checked.stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeProvisionError(f"provider registry CLI returned invalid JSON: {exc}") from exc
    else:
        try:
            builtins = json.loads((destination / "builtin.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeProvisionError(f"could not read built-in provider registry: {exc}") from exc
        providers = []
        for provider in builtins:
            env_name = provider.get("commandEnv")
            command = os.environ.get(env_name) if isinstance(env_name, str) else None
            command = command or provider.get("command")
            resolved = shutil.which(command) if isinstance(command, str) else None
            providers.append({
                **provider,
                "installed": bool(resolved),
                "resolvedCommand": str(Path(resolved).resolve()) if resolved else None,
            })
    if not isinstance(providers, list):
        raise RuntimeProvisionError("provider registry CLI did not return a provider array")
    if not any(
        isinstance(provider, dict)
        and provider.get("installed") is True
        and isinstance(provider.get("resolvedCommand"), str)
        and provider["resolvedCommand"]
        for provider in providers
    ):
        raise RuntimeProvisionError("herdr-chat needs at least one installed provider command from the Quartz provider registry")
    return destination, providers


def _nvim_runtime(source: Path, data_home: Path) -> Path:
    base = data_home / "herdr-nvim" / "app"
    base.mkdir(parents=True, exist_ok=True)
    staged = Path(tempfile.mkdtemp(prefix=".quartz-runtime.", dir=base))
    try:
        (staged / "bin").mkdir()
        shutil.copy2(source / "bin" / "herdr-nvim", staged / "bin" / "herdr-nvim")
        shutil.copy2(source / "herdr-app" / "install-nvim.sh", staged / "bin" / "install-nvim.sh")
        shutil.copytree(source / "lua", staged / "lua")
        shutil.copytree(source / "plugin", staged / "plugin")
        os.chmod(staged / "bin" / "herdr-nvim", 0o755)
        os.chmod(staged / "bin" / "install-nvim.sh", 0o755)
        stamp_hash = hashlib.sha256()
        files = sorted(p for group in ("bin", "lua", "plugin") for p in (staged / group).rglob("*") if p.is_file())
        for path in files:
            rel = path.relative_to(staged).as_posix()
            stamp_hash.update(_digest(path).encode("ascii"))
            stamp_hash.update(b"  ")
            stamp_hash.update(rel.encode("utf-8"))
            stamp_hash.update(b"\n")
        stamp = stamp_hash.hexdigest()[:16]
        (staged / "runtime-stamp").write_text(stamp + "\n", encoding="ascii")
        destination = base / stamp
        if destination.exists():
            if not _same_tree(destination, staged):
                raise RuntimeProvisionError(f"existing Nvim runtime conflicts with {destination}; left untouched")
            shutil.rmtree(staged)
            return destination
        staged.rename(destination)
        return destination
    except Exception:
        shutil.rmtree(staged, ignore_errors=True)
        raise


def _find_command(env_name: str, command: str) -> str:
    configured = os.environ.get(env_name)
    path = configured or shutil.which(command)
    if not path:
        raise RuntimeProvisionError(f"{command} is required for the selected Quartz integration")
    return str(Path(path).expanduser().resolve())


def _chat_requirements() -> tuple[str, str]:
    node = _find_command("QUARTZ_NODE_BIN", "node")
    hc = _find_command("QUARTZ_HC_BIN", "hc")
    try:
        version = subprocess.run([node, "-p", "process.versions.node"], check=True, capture_output=True, text=True, timeout=10).stdout.strip()
        major = int(version.split(".", 1)[0])
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise RuntimeProvisionError(f"could not check Node.js version: {exc}") from exc
    if major < 20:
        raise RuntimeProvisionError(f"Node.js 20 or newer is required for herdr-chat {CHAT_VERSION} (found {version})")
    return node, hc


def _app_command() -> str:
    configured = os.environ.get("HERDR_APP_BIN")
    app = configured or shutil.which("herdr-app")
    if not app:
        raise RuntimeProvisionError("herdr-app is required to validate the selected runtime mods")
    return str(Path(app).expanduser().resolve())


def _check_mod(app: str, app_home: Path, folder: Path) -> None:
    env = os.environ.copy()
    env["HERDR_APP_HOME"] = str(app_home)
    try:
        check = subprocess.run([app, "check", str(folder)], capture_output=True, text=True, env=env, timeout=30)
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeProvisionError(f"could not check {folder.name}: {exc}") from exc
    if check.returncode != 0:
        detail = (check.stderr or check.stdout).strip()
        raise RuntimeProvisionError(f"herdr-app check failed for {folder.name}: {detail or 'unknown error'}")


def _is_owned_mod(path: Path, marker: str, feature: str) -> bool:
    if path.is_symlink() or not path.is_dir():
        return False
    if feature == "chat":
        return (path / CHAT_MARK).is_file()
    if marker == "wrapper":
        wrapper = path / "bin" / "herdr-nvim"
        try:
            return NVIM_MARK in wrapper.read_text(encoding="utf-8", errors="replace")[:256]
        except OSError:
            return False
    return (path / NVIM_MOD_MARK).is_file()


def _supported_menu_base(source: str) -> bool:
    return bool(
        re.search(r"^export\s+default\s+class\s+\w+\s+extends\s+View\b", source, re.MULTILINE)
        and re.search(r"^\s+render\s*\([^)]*\)\s*\{", source, re.MULTILINE)
    )


def _chat_menu_base(app_home: Path, cache: Path) -> str:
    """Use Herdr's installed terminal menu, or the pinned minimum-version fallback."""
    installed = app_home / "mods" / "menu" / "main.js"
    if installed.is_file():
        try:
            source = installed.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            source = ""
        if _supported_menu_base(source):
            return (
                "// Herdr's shipped mods/menu/main.js, copied by Quartz at install time. "
                "Reinstalling Quartz replaces this file.\n"
                + source
            )

    destination = cache / "herdr-app" / MENU_BASE_VERSION / "menu-main.js"
    if not destination.is_file() or _digest(destination) != MENU_BASE_SHA256:
        if _offline():
            if destination.exists():
                raise RuntimeProvisionError(f"cached {destination} does not match its pinned SHA-256")
            raise RuntimeProvisionError(
                f"offline mode: Herdr's installed mods/menu/main.js is unavailable and no pinned fallback is cached at {destination}"
            )
        destination.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary_name = tempfile.mkstemp(prefix=".menu-main.js.", suffix=".part", dir=destination.parent)
        temporary = Path(temporary_name)
        try:
            digest = hashlib.sha256()
            total = 0
            with os.fdopen(fd, "wb") as output, urllib.request.urlopen(MENU_BASE_URL, timeout=60) as response:
                length = response.headers.get("Content-Length")
                if length and int(length) > MAX_MENU_BASE_BYTES:
                    raise RuntimeProvisionError("pinned Herdr menu source is unexpectedly large")
                while True:
                    block = response.read(64 * 1024)
                    if not block:
                        break
                    total += len(block)
                    if total > MAX_MENU_BASE_BYTES:
                        raise RuntimeProvisionError("pinned Herdr menu source is unexpectedly large")
                    digest.update(block)
                    output.write(block)
            if digest.hexdigest() != MENU_BASE_SHA256:
                raise RuntimeProvisionError("downloaded Herdr menu source failed its pinned SHA-256")
            os.replace(temporary, destination)
        except RuntimeProvisionError:
            raise
        except (OSError, urllib.error.URLError, ValueError) as exc:
            raise RuntimeProvisionError(f"could not download pinned Herdr menu source: {exc}") from exc
        finally:
            temporary.unlink(missing_ok=True)

    try:
        source = destination.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise RuntimeProvisionError(f"could not read pinned Herdr menu source at {destination}: {exc}") from exc
    if not _supported_menu_base(source):
        raise RuntimeProvisionError(f"pinned Herdr app {MENU_BASE_VERSION} menu has an unsupported shape")
    return (
        f"// Herdr's shipped mods/menu/main.js, pinned fallback from Herdr app {MENU_BASE_VERSION}. "
        "Reinstalling Quartz replaces this file.\n"
        + source
    )


def _prepare_chat_mods(
    repo_root: Path,
    app_home: Path,
    staged_parent: Path,
    runtime: Path,
    node: str,
    hc: str,
    agents: dict[str, str],
    app: str,
) -> list[ModInstall]:
    repo_mods = repo_root / "mods"
    mods_root = app_home / "mods"
    menu_base = _chat_menu_base(app_home, _cache_root())
    try:
        build_result = subprocess.run(
            [node, str(runtime / "host" / "main.js"), "build"],
            capture_output=True,
            text=True,
            env={**os.environ, "HERDR_APP_HOME": str(app_home)},
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeProvisionError(f"herdr-chat host could not report its build: {exc}") from exc
    if build_result.returncode != 0:
        raise RuntimeProvisionError(f"herdr-chat host build failed: {(build_result.stderr or build_result.stdout).strip()}")
    try:
        build = json.loads(build_result.stdout).get("build")
    except (json.JSONDecodeError, AttributeError) as exc:
        raise RuntimeProvisionError("herdr-chat host returned an invalid build record") from exc
    if not isinstance(build, str) or not build:
        raise RuntimeProvisionError("herdr-chat host returned no build identifier")

    config = {
        "host": str(runtime / "bin" / ("herdr-chat-host.mjs" if os.name == "nt" else "herdr-chat-host")),
        "node": node,
        "hc": hc,
        "version": CHAT_VERSION,
        "build": build,
        "installedAt": int(time.time() * 1000),
        "channel": "quartz",
        "update": "",
        **agents,
    }
    plan: list[ModInstall] = []
    for name in ("chat", "new-chat", "chat-menu"):
        source = repo_mods / name
        if not (source / "mod.json").is_file():
            raise RuntimeProvisionError(f"Quartz repo is missing bundled mods/{name}")
        destination = mods_root / name
        if (destination.exists() or destination.is_symlink()) and not _is_owned_mod(destination, CHAT_MARK, "chat"):
            raise RuntimeProvisionError(f"{destination} is not marked as herdr-chat's; left untouched")
        extra_ignore = {"config.json"} if name == "chat" else {"menu-base.js"} if name == "chat-menu" else None
        staged = _stage_tree(source, staged_parent, f"{name}-chat", extra_ignore=extra_ignore)
        (staged / CHAT_MARK).write_text(f"Installed by Quartz from bundled herdr-chat {CHAT_VERSION}.\n", encoding="utf-8")
        if name == "chat":
            (staged / "config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        elif name == "chat-menu":
            (staged / "menu-base.js").write_text(menu_base, encoding="utf-8")
        _check_mod(app, app_home, staged)
        plan.append(ModInstall(name, staged, destination, CHAT_MARK))
    return plan


def _prepare_nvim_mods(
    release: Path,
    app_home: Path,
    staged_parent: Path,
    runtime: Path,
    app: str,
) -> list[ModInstall]:
    app_mods = release / "herdr-app" / "mods"
    mods_root = app_home / "mods"
    plan: list[ModInstall] = []
    for name in ("herdr-nvim",):
        source = app_mods / name
        if not (source / "mod.json").is_file():
            raise RuntimeProvisionError(f"herdr-nvim {NVIM_VERSION} bundle is missing mods/{name}")
        destination = mods_root / name
        if (destination.exists() or destination.is_symlink()) and not _is_owned_mod(destination, "wrapper", "nvim"):
            raise RuntimeProvisionError(f"{destination} is not marked as herdr-nvim's; left untouched")
        staged = _stage_tree(source, staged_parent, f"{name}-nvim")
        wrapper = staged / "bin" / "herdr-nvim"
        wrapper.parent.mkdir(parents=True, exist_ok=True)
        app_bin = _app_command()
        lines = [
            "#!/bin/sh",
            NVIM_MARK,
            "export HERDR_NVIM_HOST=app",
            f"export HERDR_NVIM_SELF={shlex.quote(str(destination / 'bin' / 'herdr-nvim'))}",
            f"export HERDR_NVIM_PLUGIN_ROOT={shlex.quote(str(runtime))}",
            f"export HERDR_APP_BIN={shlex.quote(app_bin)}",
            f"export HERDR_APP_HOME={shlex.quote(str(app_home))}",
            f"exec {shlex.quote(str(runtime / 'bin' / 'herdr-nvim'))} \"$@\"",
            "",
        ]
        wrapper.write_text("\n".join(lines), encoding="utf-8")
        os.chmod(wrapper, 0o755)

        _check_mod(app, app_home, staged)
        plan.append(ModInstall(name, staged, destination, NVIM_MOD_MARK))
    return plan


def _commit_mods(plan: list[ModInstall]) -> None:
    installed: list[tuple[Path, Path | None]] = []
    if plan:
        plan[0].destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        for item in plan:
            backup = None
            if item.destination.exists() or item.destination.is_symlink():
                backup = item.staged.parent / f".{item.name}.old.{os.getpid()}"
                if backup.exists():
                    raise RuntimeProvisionError(f"staging path already exists: {backup}")
                item.destination.rename(backup)
            try:
                item.staged.rename(item.destination)
            except OSError:
                if backup is not None and backup.exists():
                    backup.rename(item.destination)
                raise
            installed.append((item.destination, backup))
    except Exception:
        for destination, backup in reversed(installed):
            shutil.rmtree(destination, ignore_errors=True)
            if backup is not None and backup.exists():
                backup.rename(destination)
        raise
    for _, backup in installed:
        if backup is not None:
            shutil.rmtree(backup)


def _install_chat(
    repo_root: Path,
    app_home: Path,
    stage_parent: Path,
    app: str,
    data_home: Path,
) -> list[ModInstall]:
    source = repo_root / "runtime" / "herdr-chat"
    node, hc = _chat_requirements()
    _, providers = _install_provider_registry(repo_root / "runtime" / "providers", app_home, node)
    agents = {
        provider["id"]: provider["resolvedCommand"]
        for provider in providers
        if provider.get("installed") is True
        and isinstance(provider.get("id"), str)
        and isinstance(provider.get("resolvedCommand"), str)
    }
    runtime = _chat_runtime(source, data_home)
    plan = _prepare_chat_mods(repo_root, app_home, stage_parent, runtime, node, hc, agents, app)
    return plan


def _install_nvim(
    app_home: Path,
    extracted: Path,
    asset: Asset,
    stage_parent: Path,
    app: str,
    data_home: Path,
) -> list[ModInstall]:
    release = _nvim_release_root(extracted, asset)
    runtime = _nvim_runtime(release, data_home)
    return _prepare_nvim_mods(release, app_home, stage_parent, runtime, app)


def ensure_runtime(app_home: Path, selected: set[str], repo_root: Path | None = None) -> None:
    """Install Quartz's built-in Chat runtime/mods and optional selected runtimes.

    Existing Quartz-owned copies are safely refreshed; unrelated mod folders,
    layouts, keys, and user configuration are left alone. This function never
    removes a runtime when an optional integration is not selected.
    """
    selected = set(selected)
    unknown = selected - {"chat", "nvim"}
    if unknown:
        raise RuntimeProvisionError(f"unknown Quartz integrations: {', '.join(sorted(unknown))}")
    if not selected:
        return

    app_home = Path(app_home).expanduser().resolve()
    if not app_home.is_dir():
        raise RuntimeProvisionError(f"Herdr app home does not exist: {app_home}")
    resolved_repo = Path(repo_root).expanduser().resolve() if repo_root is not None else _default_repo_root()
    app = _app_command()
    data_home = _data_home()

    nvim_archive: Path | None = None
    nvim_asset: Asset | None = None
    if "nvim" in selected:
        nvim_asset = _nvim_asset()
        nvim_archive = _download_asset(nvim_asset, _cache_root())

    with tempfile.TemporaryDirectory(prefix=".quartz-runtime-stage-", dir=app_home) as temp_name:
        temp = Path(temp_name)
        staged_parent = temp
        plan: list[ModInstall] = []
        try:
            if "chat" in selected:
                plan.extend(_install_chat(resolved_repo, app_home, staged_parent, app, data_home))
            if "nvim" in selected and nvim_archive is not None and nvim_asset is not None:
                extracted = temp / "nvim"
                _safe_extract(nvim_archive, extracted)
                plan.extend(_install_nvim(app_home, extracted, nvim_asset, staged_parent, app, data_home))
            _commit_mods(plan)
        finally:
            for item in plan:
                if item.staged.exists():
                    shutil.rmtree(item.staged, ignore_errors=True)


__all__ = [
    "RuntimeProvisionError",
    "ensure_runtime",
]

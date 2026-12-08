"""Prepare and commit Quartz layout/key integration changes."""

import json
import os
import pathlib
import shutil
import stat
import sys
import tempfile


INTEGRATIONS = {"chat", "nvim"}
SELECTIONS = {
    "none": set(),
    "chat": {"chat"},
    "nvim": {"nvim"},
    "both": {"chat", "nvim"},
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def saved_integrations(app):
    path = app / "quartz-integrations.json"
    if not path.exists():
        return set()
    value = read_json(path)
    integrations = value["integrations"]
    if not isinstance(integrations, list) or any(item not in INTEGRATIONS for item in integrations):
        raise ValueError(f"invalid integration state at {path}: integrations must contain only chat and nvim")
    return set(integrations)


def overlay_keys(repo, integration):
    return read_json(repo / "integrations" / integration / "keys.json")["layout:quartz"]


def resolve(app):
    selected = saved_integrations(app)
    if selected == {"chat", "nvim"}:
        return "both"
    return next(iter(selected), "none")


def find_node(node, identifier):
    if isinstance(node, dict):
        if node.get("id") == identifier:
            return node
        for child in node.get("children", []):
            found = find_node(child, identifier)
            if found:
                return found
    return None


def write_stage(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def prepare(repo, app, selection, stage):
    selected = SELECTIONS[selection]
    previous = saved_integrations(app)
    layout = read_json(repo / "layouts" / "quartz.json")

    if "chat" in selected:
        sessions = find_node(layout, "sessions")
        if sessions is None:
            raise ValueError("base Quartz layout has no sessions block")
        content = sessions.setdefault("content", {})
        content.setdefault("props", {})["quartzChat"] = True
        layout["terminal_menu"] = "chat-menu"
        layout.setdefault("floating", []).append({
            "id": "new-chat-commands",
            "content": {"mod": "new-chat", "props": {"role": "commands"}},
            "edge": "bottom",
            "align": "start",
        })
    if "nvim" in selected:
        layout.setdefault("floating", []).append({
            "id": "herdr-nvim-sync",
            "content": {"mod": "herdr-nvim", "props": {"role": "sync"}},
            "edge": "bottom",
            "align": "end",
        })

    keys = read_json(app / "keys.json")
    existing_quartz = keys.get("layout:quartz", {})
    base_quartz = read_json(repo / "keys.json")["layout:quartz"]
    previous_owned = {}
    for integration in previous:
        previous_owned.update(overlay_keys(repo, integration))

    # Keep Quartz-specific user bindings while dropping old base and integration
    # bindings so opting out always starts from the repository's current baseline.
    custom = {}
    for chord, command in existing_quartz.items():
        if chord in previous_owned and command == previous_owned[chord]:
            continue
        if chord in base_quartz and command == base_quartz[chord]:
            continue
        custom[chord] = command

    quartz_keys = dict(base_quartz)
    quartz_keys.update(custom)
    messages = []
    for integration in ("chat", "nvim"):
        if integration not in selected:
            continue
        for chord, command in overlay_keys(repo, integration).items():
            if chord in custom:
                if custom[chord] != command:
                    messages.append(
                        f"preserved custom Quartz binding {chord}={custom[chord]!r}; "
                        f"skipped {integration} binding {command!r}"
                    )
                continue
            quartz_keys[chord] = command
    keys["layout:quartz"] = quartz_keys

    if selected:
        sys.path.insert(0, str(repo / "scripts"))
        from quartz_runtime import ensure_runtime

        ensure_runtime(app, selected)

    stage.mkdir(parents=True, exist_ok=True)
    write_stage(stage / "layout.json", layout)
    write_stage(stage / "keys.json", keys)
    write_stage(stage / "state.json", {"integrations": sorted(selected)})
    (stage / "messages.txt").write_text("\n".join(messages) + "\n", encoding="utf-8")


def replace_following_symlink(path, staged):
    destination = path.resolve() if path.is_symlink() else path
    mode = stat.S_IMODE(destination.stat().st_mode) if destination.exists() else None
    fd, temporary = tempfile.mkstemp(prefix=f".{destination.name}.quartz-", dir=destination.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(staged.read_bytes())
        if mode is not None:
            os.chmod(temporary, mode)
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def commit(app, stage):
    messages = (stage / "messages.txt").read_text(encoding="utf-8").splitlines()
    replace_following_symlink(app / "layouts" / "quartz.json", stage / "layout.json")
    replace_following_symlink(app / "keys.json", stage / "keys.json")
    # This is the last app write and records the configuration only after the
    # runtime, Quartz mods, installed checks, and both config replacements pass.
    replace_following_symlink(app / "quartz-integrations.json", stage / "state.json")
    for message in messages:
        if message:
            print(message)


def main(args):
    command = args[0]
    if command == "resolve" and len(args) == 2:
        print(resolve(pathlib.Path(args[1])))
        return
    if command == "prepare" and len(args) == 5:
        repo, app, selection, stage = args[1:]
        if selection not in SELECTIONS:
            raise ValueError(f"unknown integration selection: {selection}")
        prepare(pathlib.Path(repo), pathlib.Path(app), selection, pathlib.Path(stage))
        return
    if command == "commit" and len(args) == 3:
        commit(pathlib.Path(args[1]), pathlib.Path(args[2]))
        return
    raise ValueError("usage: configure-quartz.py resolve <app> | prepare <repo> <app> <selection> <stage> | commit <app> <stage>")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as error:
        print(f"Quartz configuration failed: {error}", file=sys.stderr)
        raise SystemExit(1)

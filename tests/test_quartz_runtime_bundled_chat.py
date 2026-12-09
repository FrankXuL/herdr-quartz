import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))

import quartz_runtime


class BundledChatRuntimeTests(unittest.TestCase):
    def test_ensure_runtime_installs_bundled_chat_offline_and_idempotently(self):
        with tempfile.TemporaryDirectory(prefix="quartz-bundled-chat-") as tmp:
            root = Path(tmp)
            app_home = root / "herdr-app"
            data_home = root / "data"
            fake_bin = root / "bin"
            (app_home / "mods" / "menu").mkdir(parents=True)
            (app_home / "mods" / "menu" / "main.js").write_text(
                "export default class Menu extends View {\n  render() {\n    return null;\n  }\n}\n",
                encoding="utf-8",
            )
            fake_bin.mkdir()
            for cmd in ("node", "hc", "herdr-app", "agy"):
                path = fake_bin / cmd
                if cmd == "node":
                    path.write_text("#!/bin/sh\nif [ \"$1\" = \"-p\" ]; then echo 22.0.0; exit 0; fi\nexec \"" + sys.executable + "\" -c 'import json; print(json.dumps({\"version\":\"0.7.0\",\"build\":\"test-build\"}))'\n", encoding="utf-8")
                elif cmd == "herdr-app":
                    path.write_text("#!/bin/sh\n[ \"$1\" = \"check\" ] && [ -f \"$2/mod.json\" ]\n", encoding="utf-8")
                else:
                    path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                os.chmod(path, 0o755)

            env = {
                "PATH": str(fake_bin),
                "XDG_DATA_HOME": str(data_home),
                "QUARTZ_RUNTIME_OFFLINE": "1",
                "HERDR_APP_BIN": str(fake_bin / "herdr-app"),
                "QUARTZ_NODE_BIN": str(fake_bin / "node"),
                "QUARTZ_HC_BIN": str(fake_bin / "hc"),
            }
            with mock.patch.dict(os.environ, env, clear=False):
                quartz_runtime.ensure_runtime(app_home, {"chat"}, repo_root=PROJECT_ROOT)
                quartz_runtime.ensure_runtime(app_home, {"chat"}, repo_root=PROJECT_ROOT)

            runtime_dir = data_home / "herdr-chat" / "quartz"
            self.assertTrue((runtime_dir / "host" / "main.js").is_file())
            self.assertTrue((runtime_dir / "host" / "agy-skills.js").is_file())
            self.assertTrue((runtime_dir / "host" / "agy-elicitation.js").is_file())
            self.assertTrue(bool(stat.S_IMODE((runtime_dir / "bin" / "herdr-chat-host").stat().st_mode) & 0o111))

            for mod_name in ("chat", "new-chat", "chat-menu"):
                self.assertTrue((app_home / "mods" / mod_name / ".herdr-chat").is_file())
                self.assertTrue((app_home / "mods" / mod_name / "mod.json").is_file())
            config = json.loads((app_home / "mods" / "chat" / "config.json").read_text(encoding="utf-8"))
            self.assertEqual(config["channel"], "quartz")
            self.assertEqual(config["build"], "test-build")
            self.assertEqual(config["host"], str(runtime_dir / "bin" / "herdr-chat-host"))
            self.assertTrue((app_home / "mods" / "chat-menu" / "menu-base.js").is_file())


if __name__ == "__main__":
    unittest.main()

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))

import quartz_runtime


class ProviderRegistryRuntimeTests(unittest.TestCase):
    def test_offline_install_uses_custom_acp_as_its_only_provider(self):
        node = shutil.which("node")
        self.assertIsNotNone(node)
        with tempfile.TemporaryDirectory(prefix="quartz-provider-runtime-") as tmp:
            root = Path(tmp)
            app_home = root / "herdr-app"
            data_home = root / "data"
            fake_bin = root / "bin"
            (app_home / "mods" / "menu").mkdir(parents=True)
            (app_home / "mods" / "menu" / "main.js").write_text(
                "export default class Menu extends View {\n  render() {\n    return null;\n  }\n}\n",
                encoding="utf-8",
            )

            providers_path = app_home / "data" / "quartz" / "providers.json"
            providers_path.parent.mkdir(parents=True)
            custom_config = {
                "providers": [{
                    "id": "custom-acp",
                    "label": "Custom ACP",
                    "icon": "missing-icon",
                    "command": "custom-agent",
                    "commandEnv": "QUARTZ_CUSTOM_ACP_BIN",
                    "transport": "acp",
                    "acpArgs": ["acp"],
                }]
            }
            providers_path.write_text(json.dumps(custom_config), encoding="utf-8")

            fake_bin.mkdir()
            custom_agent = fake_bin / "custom-agent"
            custom_agent.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            custom_agent.chmod(0o755)
            hc = fake_bin / "hc"
            hc.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            hc.chmod(0o755)
            herdr_app = fake_bin / "herdr-app"
            herdr_app.write_text(
                "#!/bin/sh\n[ \"$1\" = \"check\" ] && [ -f \"$2/mod.json\" ]\n",
                encoding="utf-8",
            )
            herdr_app.chmod(0o755)

            env = {
                "PATH": str(fake_bin),
                "XDG_DATA_HOME": str(data_home),
                "QUARTZ_RUNTIME_OFFLINE": "1",
                "HERDR_APP_BIN": str(herdr_app),
                "QUARTZ_NODE_BIN": node,
                "QUARTZ_HC_BIN": str(hc),
                "QUARTZ_CUSTOM_ACP_BIN": str(custom_agent),
            }
            with mock.patch.dict(os.environ, env, clear=False):
                quartz_runtime.ensure_runtime(app_home, {"chat"}, repo_root=PROJECT_ROOT)

            provider_dir = app_home / "data" / "quartz" / "providers"
            self.assertTrue((provider_dir / "registry.mjs").is_file())
            self.assertTrue((provider_dir / "builtin.json").is_file())
            self.assertTrue((provider_dir / "history-paths.mjs").is_file())
            installed_builtins = json.loads((provider_dir / "builtin.json").read_text(encoding="utf-8"))
            myflicker = next(provider for provider in installed_builtins if provider["id"] == "myflicker")
            self.assertEqual(myflicker["history"]["alternateRootDirs"], [".codeflicker/projects"])
            self.assertEqual(json.loads(providers_path.read_text(encoding="utf-8")), custom_config)

            listed = subprocess.run(
                [node, str(provider_dir / "registry.mjs"), "providers", "--app-home", str(app_home)],
                check=True,
                capture_output=True,
                text=True,
                env={
                    **os.environ,
                    "PATH": str(fake_bin),
                    "QUARTZ_CUSTOM_ACP_BIN": str(custom_agent),
                },
            )
            providers = json.loads(listed.stdout)
            custom = providers[-1]
            self.assertEqual(custom["id"], "custom-acp")
            self.assertEqual(custom["transport"], "acp")
            self.assertTrue(custom["installed"])
            self.assertEqual(custom["resolvedCommand"], str(custom_agent))
            self.assertIsNone(custom["icon"], "the CLI should mark missing custom icons for UI fallback")
            self.assertFalse(any(provider["installed"] for provider in providers[:-1]))

            chat_config = json.loads((app_home / "mods" / "chat" / "config.json").read_text(encoding="utf-8"))
            self.assertEqual(chat_config["custom-acp"], str(custom_agent))
            for mod_name in ("chat", "new-chat", "chat-menu"):
                self.assertTrue((app_home / "mods" / mod_name / ".herdr-chat").is_file())
                self.assertTrue((app_home / "mods" / mod_name / "mod.json").is_file())


if __name__ == "__main__":
    unittest.main()

#!/bin/sh
# Installs the Quartz layout: its wb-* mods, the editor mods it builds on (added only when
# missing), the layout, both themes and the
# layout:quartz keys. The frame is Quartz's own (wb-*); the mods it builds on come from
# herdr-ide and are added only when missing.
#
#   scripts/install-quartz.sh            # install, print how to switch
#   HERDR_APP_HOME=... scripts/install-quartz.sh
set -eu

APP="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
NEW="wb-projects wb-tools wb-titlebar wb-tabs wb-search wb-commands wb-explorer wb-git wb-agents wb-pane"
SHARED="ide-explorer ide-editor ide-editor-menu ide-changes ide-fileops ide-outline ide-branches ide-worktrees ide-spaces"

command -v herdr-app >/dev/null 2>&1 || { echo "herdr-app is not on PATH" >&2; exit 1; }
[ -d "$APP" ] || { echo "no Herdr app folder at $APP" >&2; exit 1; }

for m in $NEW $SHARED; do
  herdr-app check "$REPO/mods/$m" >/dev/null 2>&1 || { echo "check failed: mods/$m" >&2; exit 1; }
done

# A mod folder must appear with its mod.json already in place, or Herdr docks it.
# wb-* mods are this layout's own: always replaced. The shared ide-* mods are only
# installed when missing, so an installed copy the IDE layout already runs is never
# replaced or downgraded by this script.
mkdir -p "$APP/mods-incoming"
for m in $NEW; do
  rm -rf "$APP/mods-incoming/$m"
  rsync -a --exclude '*.d.ts' --exclude 'jsconfig.json' --exclude '.DS_Store' --exclude '*.error' \
    "$REPO/mods/$m/" "$APP/mods-incoming/$m/"
  rm -rf "$APP/mods/$m"
  mv "$APP/mods-incoming/$m" "$APP/mods/"
done
MISSING=""
for m in $SHARED; do
  [ -d "$APP/mods/$m" ] && continue
  MISSING="$MISSING $m"
  rsync -a --exclude '*.d.ts' --exclude 'jsconfig.json' --exclude '.DS_Store' --exclude '*.error' \
    "$REPO/mods/$m/" "$APP/mods-incoming/$m/"
  mv "$APP/mods-incoming/$m" "$APP/mods/"
done
rmdir "$APP/mods-incoming" 2>/dev/null || true
[ -z "$MISSING" ] || echo "added missing shared mods:$MISSING"

cp "$REPO/layouts/quartz.json" "$APP/layouts/"
cp "$REPO/themes/quartz-light.json" "$REPO/themes/quartz-dark.json" "$APP/themes/"

# Add or replace only this layout's key section; every other section stays as it is.
python3 - "$REPO" "$APP" <<'PY'
import json, sys
repo, app = sys.argv[1], sys.argv[2]
keys = json.load(open(f"{app}/keys.json"))
keys["layout:quartz"] = json.load(open(f"{repo}/keys.json"))["layout:quartz"]
with open(f"{app}/keys.json", "w") as f:
    json.dump(keys, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY

for m in $NEW; do herdr-app check "$APP/mods/$m" >/dev/null 2>&1 || { echo "installed check failed: $m" >&2; exit 1; }; done
echo "installed: $(echo $NEW | wc -w | tr -d ' ') Quartz mods, $(echo $SHARED | wc -w | tr -d ' ') shared mods, layouts/quartz.json, layout:quartz keys"
echo "switch to it:  herdr-app do layout.switch '{\"name\":\"quartz\"}'"
echo "other layouts in Herdr are untouched; this pack only adds quartz"

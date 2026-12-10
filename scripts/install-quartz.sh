#!/bin/sh
# Installs the Quartz layout: its wb-* mods, the shared provider registry, bundled upstream
# mods and the editor mods it builds on (both added only when missing), layout, themes and keys.
# The frame is Quartz's own (wb-*); the other mods remain upstream-owned.
#
#   scripts/install-quartz.sh [--integrations none|chat|nvim|both]
#   HERDR_APP_HOME=... scripts/install-quartz.sh
set -eu

APP="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
NEW="wb-projects wb-tools wb-titlebar wb-tabs wb-search wb-omnisearch wb-commands wb-explorer wb-git wb-history wb-agents wb-pane wb-session-restore wb-links usage-meter"
SHARED="ide-explorer ide-editor ide-editor-menu ide-changes ide-fileops ide-outline ide-branches ide-worktrees ide-spaces"

usage() {
  echo "usage: $0 [--integrations none|chat|nvim|both]" >&2
  exit 2
}

if [ "$#" -eq 0 ]; then
  # An existing selection is sticky across ordinary reinstallations. A fresh
  # install has no cache and starts with no optional integrations.
  SELECTED="$(python3 "$REPO/scripts/configure-quartz.py" resolve "$APP")"
elif [ "$#" -eq 2 ] && [ "$1" = "--integrations" ]; then
  case "$2" in
    none|chat|nvim|both) SELECTED="$2" ;;
    *) usage ;;
  esac
else
  usage
fi

command -v herdr-app >/dev/null 2>&1 || { echo "herdr-app is not on PATH" >&2; exit 1; }
[ -d "$APP" ] || { echo "no Herdr app folder at $APP" >&2; exit 1; }

for m in $NEW $SHARED; do
  herdr-app check "$REPO/mods/$m" >/dev/null 2>&1 || { echo "check failed: mods/$m" >&2; exit 1; }
done

# Compose and validate config before replacing installed mods or themes. The
# private staging directory is discarded if any later install step fails.
STAGE="$(mktemp -d "$APP/.quartz-install.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
trap 'exit 1' HUP INT TERM
python3 "$REPO/scripts/configure-quartz.py" prepare "$REPO" "$APP" "$SELECTED" "$STAGE"

# A mod folder must appear with its mod.json already in place, or Herdr docks it.
# wb-* mods are this layout's own: always replaced. Bundled upstream mods and shared ide-*
# mods are only installed when missing, so an installed copy is never replaced or downgraded.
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

cp "$REPO/themes/quartz-light.json" "$REPO/themes/quartz-dark.json" "$APP/themes/"

for m in $NEW; do herdr-app check "$APP/mods/$m" >/dev/null 2>&1 || { echo "installed check failed: $m" >&2; exit 1; }; done

python3 "$REPO/scripts/configure-quartz.py" commit "$APP" "$STAGE"
rm -rf "$STAGE"
trap - EXIT HUP INT TERM

echo "installed: $(echo $NEW | wc -w | tr -d ' ') Quartz mods, $(echo $SHARED | wc -w | tr -d ' ') shared mods, layouts/quartz.json, layout:quartz keys"
echo "switch to it:  herdr-app do layout.switch '{\"name\":\"quartz\"}'"
echo "other layouts in Herdr are untouched; this pack only adds quartz"

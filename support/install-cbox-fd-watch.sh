#!/bin/sh
# Host-side installer for the cbox virtiofs FD watchdog. Run on goodmold, not
# in a box, from a checkout/copy that is not mounted into any box:
#   cp -R ~/git/aard/cbox /tmp/cbox-install
#   /tmp/cbox-install/support/install-cbox-fd-watch.sh
# The installer refuses to run when its source tree or the destination overlaps
# any configured box mount, then installs cbox and the LaunchAgent.
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PYTHON="${CBOX_PYTHON:-$(command -v python3 || true)}"
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
if [ -z "$PYTHON" ]; then
  for p in \
    /opt/homebrew/bin/python3 \
    /usr/local/bin/python3 \
    /usr/bin/python3 \
    "/etc/profiles/per-user/$(/usr/bin/id -un)/bin/python3" \
    "$HOME/.local/bin/python3" \
    "$HOME/bin/python3" \
    /nix/var/nix/profiles/default/bin/python3
  do
    if [ -x "$p" ]; then PYTHON="$p"; break; fi
  done
fi
if [ -z "$PYTHON" ] || [ ! -x "$PYTHON" ]; then
  echo "cbox fd-watch: python3 not found (set CBOX_PYTHON)" >&2
  exit 1
fi
SRC="${CBOX_SRC:-$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)}"
SUPPORT="$SRC/support"
DEST="$HOME/.local/libexec/cbox"
PLIST="$HOME/Library/LaunchAgents/com.aardsoft.cbox-fd-watch.plist"
TEMPLATE="$SUPPORT/com.aardsoft.cbox-fd-watch.plist"
for f in "$SRC/cbox" "$TEMPLATE"; do
  if [ ! -f "$f" ]; then
    echo "cbox fd-watch: missing $f" >&2
    exit 1
  fi
done

"$PYTHON" - "$HOME" "$SRC" "$SCRIPT_DIR" "$DEST" \
  "$HOME/.config/cbox" "$HOME/Library/LaunchAgents" <<'PY'
import json
import sys
from pathlib import Path

home = Path(sys.argv[1]).resolve()
src = Path(sys.argv[2]).resolve()
script_dir = Path(sys.argv[3]).resolve()
dest = Path(sys.argv[4]).resolve()
protected = [dest] + [Path(x).resolve() for x in sys.argv[5:]]

def near(a: Path, b: Path) -> bool:
    return a == b or a in b.parents or b in a.parents

boxes_dir = home / ".config" / "cbox" / "boxes"
if boxes_dir.is_dir():
    for path in sorted(boxes_dir.glob("*.json")):
        try:
            cfg = json.loads(path.read_text())
        except (OSError, ValueError) as exc:
            sys.exit(f"cbox fd-watch: cannot parse {path}: {exc}")
        name = cfg.get("name", path.stem)
        for mount in cfg.get("mounts") or []:
            raw = mount.get("from") if isinstance(mount, dict) else None
            if not isinstance(raw, str):
                continue
            mp = Path(raw).expanduser().resolve()
            for source in (src, script_dir):
                if near(mp, source):
                    sys.exit(
                        f"cbox fd-watch: refusing to install from box-writable "
                        f"source {source}: box {name} mounts {mp}; copy the "
                        f"checkout to a path not mounted into any box and run "
                        f"the installer there"
                    )
            for target in protected:
                if near(mp, target):
                    sys.exit(
                        f"cbox fd-watch: refusing to install: box {name} "
                        f"mounts protected host path {mp} (overlaps {target})"
                    )
PY

mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
"$PYTHON" - "$TEMPLATE" "$PLIST" "$PYTHON" "$DEST" "$HOME" <<'PY'
import plistlib
import sys

template, plist_path, python, dest, home = sys.argv[1:6]
text = open(template, encoding="utf-8").read()
for key, value in {
    "__PYTHON__": python,
    "__DEST__": dest,
    "__HOME__": home,
}.items():
    text = text.replace(key, value)
try:
    data = plistlib.loads(text.encode("utf-8"))
except Exception as exc:
    sys.exit(f"cbox fd-watch: invalid plist template: {exc}")
with open(plist_path, "wb") as fh:
    plistlib.dump(data, fh)
PY
install -m 755 "$SRC/cbox" "$DEST/cbox"
/bin/launchctl bootout "gui/$(/usr/bin/id -u)/com.aardsoft.cbox-fd-watch" 2>/dev/null || true
/bin/launchctl bootstrap "gui/$(/usr/bin/id -u)" "$PLIST"
/bin/launchctl print "gui/$(/usr/bin/id -u)/com.aardsoft.cbox-fd-watch" >/dev/null
echo "installed cbox FD watchdog in $DEST and bootstrapped com.aardsoft.cbox-fd-watch"

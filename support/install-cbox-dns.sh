#!/bin/sh
# Host-side installer for cbox DNS runtime artifacts. Run on goodmold, not in
# a box, from a host-only trusted checkout/artifact that is not mounted into
# any box (copying to /tmp does not cleanse provenance: if a box can write the
# source, it can tamper with these artifacts or this installer before the host
# copies them):
#   CBOX_SRC=/tmp/cbox-install /tmp/cbox-install/support/install-cbox-dns.sh
# The installer refuses to run when its source tree, destination, interpreter,
# or host tool directories overlap any configured box mount, then installs the
# DNS runtime and LaunchAgent (migrating the old com.aardsoft.cbox-dns label).
set -eu

# Do not trust the inherited PATH for host tools or the interpreter.
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
SCRIPT_DIR=$(CDPATH= cd -- "$(/usr/bin/dirname "$0")" && pwd)
TRUSTED_ROOTS="/opt/homebrew/ /usr/local/ /usr/ /bin/ /sbin/ /etc/profiles/per-user/ /nix/ /run/current-system/ /opt/local/"

fail() {
  echo "cbox dns: $*" >&2
  exit 1
}

resolve_file() {
  p=$1
  case $p in /*) ;; *) return 1 ;; esac
  i=0
  while [ -L "$p" ]; do
    i=$((i + 1))
    if [ "$i" -gt 40 ]; then return 1; fi
    link=$(/usr/bin/readlink "$p") || return 1
    case $link in
      /*) p=$link ;;
      *) p="$(/usr/bin/dirname "$p")/$link" ;;
    esac
  done
  [ -f "$p" ] && [ -x "$p" ] || return 1
  dir=$(CDPATH= cd -P "$(/usr/bin/dirname "$p")" 2>/dev/null && pwd) || return 1
  printf '%s/%s\n' "${dir%/}" "$(/usr/bin/basename "$p")"
}

trusted_python() {
  candidate=$1
  [ -n "$candidate" ] || return 1
  resolved=$(resolve_file "$candidate") || return 1
  for root in $TRUSTED_ROOTS; do
    case $resolved in
      "$root"*) return 0 ;;
    esac
  done
  return 1
}

PYTHON=""
if [ "${CBOX_PYTHON:-}" ]; then
  case $CBOX_PYTHON in
    /*) ;;
    *) fail "CBOX_PYTHON must be an absolute path" ;;
  esac
  trusted_python "$CBOX_PYTHON" || fail "CBOX_PYTHON must resolve to an executable under a trusted root"
  PYTHON=$(resolve_file "$CBOX_PYTHON")
else
  USER_NAME=$(/usr/bin/id -un)
  for candidate in \
    /opt/homebrew/bin/python3 \
    /usr/local/bin/python3 \
    /usr/bin/python3 \
    "/etc/profiles/per-user/$USER_NAME/bin/python3" \
    /nix/var/nix/profiles/default/bin/python3 \
    /run/current-system/sw/bin/python3 \
    /opt/local/bin/python3
  do
    if trusted_python "$candidate"; then
      PYTHON=$(resolve_file "$candidate")
      break
    fi
  done
fi
[ -n "$PYTHON" ] || fail "no trusted python3 found (install one under /opt/homebrew, /usr/local, /usr, nix, or set CBOX_PYTHON to an absolute trusted path)"

SRC="${CBOX_SRC:-$SCRIPT_DIR}"
if [ -f "$SRC/support/cbox-dns-proxy.py" ]; then
  SRC="$SRC/support"
fi
DEST="$HOME/.local/libexec/cbox"
PLIST="$HOME/Library/LaunchAgents/fi.aardsoft.cbox-dns.plist"
for f in cbox-dns-proxy.py cbox-dns-stub cbox-dns-start.sh pi-repo-entrypoint pi-review-chat.js; do
  [ -f "$SRC/$f" ] || fail "missing $SRC/$f"
done
SRC=$(CDPATH= cd -P -- "$SRC" && pwd) || fail "cannot resolve SRC: $SRC"

"$PYTHON" -I - "$HOME" "$SRC" "$SCRIPT_DIR" "$DEST" \
  "$HOME/.config/cbox" "$HOME/Library/LaunchAgents" "$PYTHON" <<'PY'
import json
import os
import sys
from pathlib import Path

home = Path(sys.argv[1]).resolve()
src = Path(sys.argv[2]).resolve()
script_dir = Path(sys.argv[3]).resolve()
dest = Path(sys.argv[4]).resolve()
default_cfg = Path(sys.argv[5]).resolve()
launch_agents = Path(sys.argv[6]).resolve()
python_path = Path(sys.argv[7]).resolve()
protected = [dest, launch_agents, python_path]

cfg_env = os.environ.get("CBOX_CONFIG_DIR")
if cfg_env:
    roots = [Path(cfg_env).expanduser().resolve()]
else:
    roots = [default_cfg.resolve()]
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        xdg_root = (Path(xdg).expanduser() / "cbox").resolve()
        if xdg_root not in roots:
            roots.append(xdg_root)
for root in roots:
    if root not in protected:
        protected.append(root)

tool_roots = [
    "/opt/homebrew", "/usr/local", "/opt/local", "/usr", "/bin", "/sbin",
    "/nix", "/run/current-system", "/etc/profiles/per-user",
    "/Library/Developer",
    str(home / ".local/bin"), str(home / "bin"),
]
for root in tool_roots:
    p = Path(root).resolve()
    if p not in protected:
        protected.append(p)
for container in (home / ".local/bin/container", home / "bin/container"):
    if container.exists():
        p = container.resolve()
        if p not in protected:
            protected.append(p)


def near(a: Path, b: Path) -> bool:
    return a == b or a in b.parents or b in a.parents


boxes_dirs = [root / "boxes" for root in roots if (root / "boxes").is_dir()]
if not boxes_dirs:
    tried = ", ".join(str(root / "boxes") for root in roots)
    sys.exit(
        f"cbox dns: no cbox boxes directory found (tried: {tried}); "
        f"refusing to skip box mount guard"
    )
for boxes_dir in boxes_dirs:
    for path in sorted(boxes_dir.glob("*.json")):
        try:
            cfg = json.loads(path.read_text())
        except (OSError, ValueError) as exc:
            sys.exit(f"cbox dns: cannot parse {path}: {exc}")
        name = cfg.get("name", path.stem)
        for mount in cfg.get("mounts") or []:
            raw = mount.get("from") if isinstance(mount, dict) else None
            if not isinstance(raw, str):
                continue
            mp = Path(raw).expanduser().resolve()
            for source in (src, script_dir):
                if near(mp, source):
                    sys.exit(
                        f"cbox dns: refusing to install from box-writable "
                        f"source {source}: box {name} mounts {mp}; copy the "
                        f"checkout to a path not mounted into any box and run "
                        f"the installer there"
                    )
            mode = mount.get("mode") if isinstance(mount, dict) else None
            for target in protected:
                if near(mp, target):
                    if target == dest and mode == "ro" and (mp == dest or dest in mp.parents):
                        continue
                    sys.exit(
                        f"cbox dns: refusing to install: box {name} "
                        f"mounts protected host path {mp} (overlaps {target})"
                    )
PY

mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
install -m 755 "$SRC/cbox-dns-proxy.py" "$DEST/cbox-dns-proxy.py"
install -m 755 "$SRC/cbox-dns-stub" "$DEST/cbox-dns-stub"
install -m 755 "$SRC/cbox-dns-start.sh" "$DEST/cbox-dns-start.sh"
install -m 755 "$SRC/pi-repo-entrypoint" "$DEST/pi-repo-entrypoint"
install -m 644 "$SRC/pi-review-chat.js" "$DEST/pi-review-chat.js"
# Generate the LaunchAgent with the resolved trusted interpreter, destination,
# home and a trusted PATH (do not install a plist with hardcoded user paths).
"$PYTHON" -I - "$PLIST" "$PYTHON" "$DEST" "$HOME" <<'PY'
import os
import plistlib
import sys
import tempfile
from pathlib import Path

plist_path, python, dest, home = sys.argv[1:5]
env_path = (
    "/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin:/usr/bin:/bin:"
    f"{home}/.local/bin:{home}/bin"
)
data = {
    "Label": "fi.aardsoft.cbox-dns",
    "ProgramArguments": [
        python,
        f"{dest}/cbox-dns-proxy.py",
        "--listen",
        "127.0.0.1",
        "--port",
        "5354",
    ],
    "RunAtLoad": True,
    "KeepAlive": True,
    "ThrottleInterval": 10,
    "EnvironmentVariables": {
        "HOME": home,
        "PATH": env_path,
    },
    "StandardOutPath": f"{home}/Library/Logs/cbox-dns.log",
    "StandardErrorPath": f"{home}/Library/Logs/cbox-dns.err.log",
}
parent = Path(plist_path).parent
tmp = None
try:
    with tempfile.NamedTemporaryFile(
        dir=parent, prefix=".cbox-dns.", suffix=".plist.tmp", delete=False
    ) as fh:
        tmp = fh.name
        plistlib.dump(data, fh)
    os.chmod(tmp, 0o644)
    os.replace(tmp, plist_path)
    tmp = None
finally:
    if tmp is not None:
        try:
            os.unlink(tmp)
        except OSError:
            pass
PY
# Remove stale legacy copies from the box-writable .aard/bin mount, but never
# traverse a symlinked .aard/bin.
AARD_BIN="$HOME/.aard/bin"
if [ -L "$AARD_BIN" ]; then
  echo "cbox dns: skipping legacy .aard/bin cleanup (symlink: $AARD_BIN)" >&2
elif [ -d "$AARD_BIN" ]; then
  rm -f "$AARD_BIN/cbox-dns-proxy.py" "$AARD_BIN/cbox-dns-stub" \
        "$AARD_BIN/pi-repo-entrypoint"
fi
# Migrate from the pre-rename reverse-DNS label if present.
/bin/launchctl bootout "gui/$(/usr/bin/id -u)/com.aardsoft.cbox-dns" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/com.aardsoft.cbox-dns.plist"
/bin/launchctl bootout "gui/$(/usr/bin/id -u)/fi.aardsoft.cbox-dns" 2>/dev/null || true
/bin/launchctl bootstrap "gui/$(/usr/bin/id -u)" "$PLIST"
/bin/launchctl print "gui/$(/usr/bin/id -u)/fi.aardsoft.cbox-dns" >/dev/null
echo "installed cbox DNS runtime in $DEST and bootstrapped fi.aardsoft.cbox-dns"

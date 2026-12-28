#!/bin/sh
# Host-side installer for the cbox virtiofs FD watchdog. Run on goodmold, not
# in a box. Copies the cbox executable out of the box-writable repo into
# ~/.local/libexec/cbox (not mounted into any existing box), then installs and
# bootstraps the host LaunchAgent.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
SRC="/Users/bwachter/git/aard/cbox"
SUPPORT="$SRC/support"
DEST="$HOME/.local/libexec/cbox"
PLIST="$HOME/Library/LaunchAgents/com.aardsoft.cbox-fd-watch.plist"
mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
install -m 755 "$SRC/cbox" "$DEST/cbox"
install -m 644 "$SUPPORT/com.aardsoft.cbox-fd-watch.plist" "$PLIST"
/bin/launchctl bootout "gui/$(/usr/bin/id -u)/com.aardsoft.cbox-fd-watch" 2>/dev/null || true
/bin/launchctl bootstrap "gui/$(/usr/bin/id -u)" "$PLIST"
/bin/launchctl print "gui/$(/usr/bin/id -u)/com.aardsoft.cbox-fd-watch" >/dev/null
echo "installed cbox FD watchdog in $DEST and bootstrapped com.aardsoft.cbox-fd-watch"

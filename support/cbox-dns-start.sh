#!/bin/sh
# Start the in-box DNS stub on 127.0.0.1:53 and point /etc/resolv.conf at it.
#
# Reusable from any cbox entrypoint (pi-repo-entrypoint, tmux-restore-entrypoint,
# etc.) before anything on the box needs network/DNS.  No-op when
# PI_DNS_RELAY_PORT (or CBOX_DNS_RELAY_PORT) is unset/empty.
#
# Environment:
#   PI_DNS_RELAY_PORT / CBOX_DNS_RELAY_PORT  host relay port (e.g. 5354)
#   CBOX_DNS_LOG                            stub log path (default /tmp/cbox-dns-stub.log)
#   CBOX_DNS_GATEWAY / HOST_GATEWAY         host gateway IP (default: route lookup)
#   CBOX_DNS_STUB                           stub path (default beside this script)
set -u

log() {
  printf '%s cbox-dns-start: %s\n' "$(date '+%Y-%m-%dT%H:%M:%S' 2>/dev/null || echo '?')" "$*"
}

RELAY_PORT="${CBOX_DNS_RELAY_PORT:-${PI_DNS_RELAY_PORT:-}}"
if [ -z "$RELAY_PORT" ]; then
  exit 0
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DNS_STUB="${CBOX_DNS_STUB:-$SCRIPT_DIR/cbox-dns-stub}"
DNS_LOG="${CBOX_DNS_LOG:-/tmp/cbox-dns-stub.log}"

if [ ! -x "$DNS_STUB" ]; then
  log "ERROR: DNS relay port $RELAY_PORT set but $DNS_STUB is missing" >&2
  exit 1
fi
if ! command -v sudo >/dev/null 2>&1; then
  log "ERROR: sudo missing; cannot bind 127.0.0.1:53 for DNS stub" >&2
  exit 1
fi
# cbox writes /etc/sudoers.d/90-<user> in setup_user after container start, so
# a fresh box's entrypoint can briefly race it.  Wait (bounded) for passwordless
# sudo before giving up.
SUDO_WAIT=0
while ! sudo -n true 2>/dev/null; do
  if [ "$SUDO_WAIT" -ge 120 ]; then
    log "ERROR: passwordless sudo unavailable; cannot bind 127.0.0.1:53 for DNS stub" >&2
    exit 1
  fi
  SUDO_WAIT=$((SUDO_WAIT + 1))
  sleep 0.25
done

# Host gateway of the container's default route.  Apple's container runtime
# picks a fresh bridge subnet after a host/runtime restart, so a hardcoded
# gateway breaks box DNS and relays.
host_gateway() {
  gw=""
  if command -v ip >/dev/null 2>&1; then
    gw=$(ip route 2>/dev/null | awk '/^default /{print $3; exit}')
  fi
  if [ -z "$gw" ] && [ -r /proc/net/route ]; then
    g=$(awk '$2=="00000000"{print $3; exit}' /proc/net/route)
    if [ -n "$g" ]; then
      b0=${g%??????}; b1=${g#??}; b1=${b1%????}
      b2=${g#????}; b2=${b2%??}; b3=${g#??????}
      gw=$(printf '%d.%d.%d.%d' "0x$b3" "0x$b2" "0x$b1" "0x$b0")
    fi
  fi
  printf '%s\n' "$gw"
}

GATEWAY="${CBOX_DNS_GATEWAY:-${HOST_GATEWAY:-}}"
if [ -z "$GATEWAY" ]; then
  GATEWAY=$(host_gateway)
fi
if [ -z "$GATEWAY" ]; then
  log "ERROR: could not determine default-route gateway for DNS stub" >&2
  exit 1
fi

case "$DNS_LOG" in
  */*)
    log_dir="${DNS_LOG%/*}"
    [ -n "$log_dir" ] && mkdir -p "$log_dir" 2>/dev/null || true
    ;;
esac

dns_stub_supervisor() {
  while :; do
    sudo -n "$DNS_STUB" \
      --gateway "$GATEWAY" --port "$RELAY_PORT" \
      --listen 127.0.0.1 --listen-port 53 >>"$DNS_LOG" 2>&1
    sleep 1
  done
}
dns_stub_supervisor &

DNS_READY=0
DNS_WAIT=0
while [ "$DNS_WAIT" -lt 10 ]; do
  if "$DNS_STUB" --probe --listen 127.0.0.1 --listen-port 53 >/dev/null 2>&1; then
    DNS_READY=1
    break
  fi
  DNS_WAIT=$((DNS_WAIT + 1))
  sleep 0.2
done
if [ "$DNS_READY" -ne 1 ]; then
  log "ERROR: DNS stub failed readiness probe; see $DNS_LOG" >&2
  exit 1
fi

# Replace nameserver lines in place (tee keeps the inode in case the runtime
# bind-mounts resolv.conf), preserving search/options.
RESOLV_TMP=$(mktemp /tmp/cbox-resolv.XXXXXX 2>/dev/null || echo /tmp/cbox-resolv.$$)
{
  printf 'nameserver 127.0.0.1\n'
  if [ -r /etc/resolv.conf ]; then
    grep -Ev '^[[:space:]]*nameserver[[:space:]]' /etc/resolv.conf || true
  fi
} > "$RESOLV_TMP"
if ! cat "$RESOLV_TMP" | sudo -n tee /etc/resolv.conf >/dev/null 2>&1; then
  log "WARN: could not rewrite /etc/resolv.conf (pass --dns 127.0.0.1 at create)" >&2
fi
rm -f "$RESOLV_TMP"
log "started DNS stub 127.0.0.1:53 -> $GATEWAY:$RELAY_PORT (tcp)"

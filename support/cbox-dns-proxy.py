#!/usr/bin/env python3
"""Host-side DNS policy proxy for cbox containers.

Listens for DNS-over-TCP queries from boxes and forwards them using the host's
current resolver policy:
  - per-domain servers from /etc/resolver/<domain> (e.g. local unbound)
  - default servers from `scutil --dns` on macOS (current non-scoped resolver)
Configuration is re-read when it is older than REFRESH_SECONDS, so moving
between networks updates upstreams without restarting the proxy or boxes.

Usage: cbox-dns-proxy.py [--listen 127.0.0.1] [--port 5354]
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

REFRESH_SECONDS = 2.0
UPSTREAM_TIMEOUT = 1.5
UPSTREAM_TOTAL_TIMEOUT = 4.0
RESOLVER_DIR = Path("/etc/resolver")
SCUTIL = "/usr/sbin/scutil" if os.path.exists("/usr/sbin/scutil") else shutil.which("scutil")


class ResolverConfig:
    def __init__(self, default_upstreams, domain_upstreams):
        self.default_upstreams = default_upstreams  # [(ip, port)]
        self.domain_upstreams = domain_upstreams  # [(suffix, ip, port)]


def _parse_resolver_dir(path: Path):
    rules = []
    try:
        entries = sorted(path.iterdir())
    except OSError:
        return rules
    for entry in entries:
        if not entry.is_file() or entry.name.startswith("."):
            continue
        domain = entry.name.strip().strip(".").lower()
        if not domain or domain == "~":
            continue
        nameservers = []
        port = 53
        try:
            lines = entry.read_text(errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            parts = line.strip().split()
            if len(parts) >= 2 and parts[0] == "nameserver":
                ip = parts[1]
                if ip and ip not in nameservers:
                    nameservers.append(ip)
            elif len(parts) >= 2 and parts[0] == "port":
                try:
                    port = int(parts[1])
                except ValueError:
                    pass
        for nameserver in nameservers:
            rules.append((domain, nameserver, port))
    # Longest suffix wins (all nameservers for that suffix are kept).
    rules.sort(key=lambda r: len(r[0].split(".")), reverse=True)
    return rules


def _parse_scutil_dns(text: str):
    """Return default upstreams from the non-scoped part of scutil --dns."""
    sections = text.split("DNS configuration (for scoped queries)")
    main = sections[0]
    blocks = []
    current = None
    for raw in main.splitlines():
        line = raw.strip()
        if line.startswith("resolver #"):
            if current is not None:
                blocks.append(current)
            current = {"nameservers": [], "domain": False, "flags": ""}
        elif current is not None:
            if line.startswith("nameserver["):
                _, _, val = line.partition(":")
                ip = val.strip()
                if ip:
                    current["nameservers"].append(ip)
            elif line.startswith("domain"):
                current["domain"] = True
            elif line.startswith("flags"):
                _, _, val = line.partition(":")
                current["flags"] = val.strip()
    if current is not None:
        blocks.append(current)

    defaults = []
    for b in blocks:
        if "Scoped" in b["flags"] or b["domain"]:
            continue
        for ip in b["nameservers"]:
            item = (ip, 53)
            if item not in defaults:
                defaults.append(item)
    return defaults


def _parse_resolv_conf(path: Path = Path("/etc/resolv.conf")):
    nameservers = []
    try:
        lines = path.read_text(errors="replace").splitlines()
    except OSError:
        return nameservers
    for line in lines:
        parts = line.strip().split()
        if len(parts) >= 2 and parts[0] == "nameserver":
            ip = parts[1]
            if ip not in ("127.0.0.1", "::1") and (ip, 53) not in nameservers:
                nameservers.append((ip, 53))
    return nameservers


_last_fallback_log = 0.0
_fallback_lock = threading.Lock()


def _log_fallback() -> None:
    global _last_fallback_log
    now = time.monotonic()
    with _fallback_lock:
        if now - _last_fallback_log < 30.0:
            return
        _last_fallback_log = now
    print("cbox-dns-proxy: no scutil defaults, falling back to /etc/resolv.conf",
          file=sys.stderr, flush=True)


def load_config() -> ResolverConfig:
    domain_rules = _parse_resolver_dir(RESOLVER_DIR)
    defaults = []
    if SCUTIL:
        try:
            out = subprocess.run(
                [SCUTIL, "--dns"],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            if out.returncode == 0:
                defaults = _parse_scutil_dns(out.stdout)
        except (OSError, subprocess.SubprocessError):
            defaults = []
    if not defaults:
        _log_fallback()
        defaults = _parse_resolv_conf()
    return ResolverConfig(defaults, domain_rules)


class ConfigCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.initial_lock = threading.Lock()
        self.loaded_at = 0.0
        self.config = None
        self.signature = None
        self.refreshing = False

    def _publish(self, config: ResolverConfig) -> None:
        sig = (tuple(config.default_upstreams),
               tuple(config.domain_upstreams))
        with self.lock:
            self.config = config
            self.loaded_at = time.monotonic()
            changed = sig != self.signature
            self.signature = sig
            self.refreshing = False
        if changed:
            print(f"cbox-dns-proxy: defaults={config.default_upstreams} "
                  f"domains={config.domain_upstreams}",
                  flush=True)

    def _refresh(self) -> None:
        try:
            self._publish(load_config())
        except Exception as exc:
            with self.lock:
                self.refreshing = False
            print(f"cbox-dns-proxy: config refresh failed: {exc}",
                  file=sys.stderr, flush=True)

    def get(self) -> ResolverConfig:
        with self.lock:
            cfg = self.config
            stale = cfg is None or (time.monotonic() - self.loaded_at >= REFRESH_SECONDS)
            start_refresh = stale and not self.refreshing
            if start_refresh:
                self.refreshing = True
        if cfg is None:
            # Initial load must complete before we can answer; serialize it.
            with self.initial_lock:
                with self.lock:
                    cfg = self.config
                    if cfg is not None:
                        return cfg
                try:
                    fresh = load_config()
                except Exception:
                    fresh = ResolverConfig([], [])
                self._publish(fresh)
                with self.lock:
                    return self.config
        if start_refresh:
            threading.Thread(target=self._refresh, daemon=True).start()
        return cfg


CONFIG = ConfigCache()


def parse_qname(packet: bytes):
    if len(packet) < 12:
        return None
    flags = struct.unpack("!H", packet[2:4])[0]
    if flags & 0x8000:
        return None
    qdcount = struct.unpack("!H", packet[4:6])[0]
    if qdcount < 1:
        return ""
    labels = []
    i = 12
    while i < len(packet):
        length = packet[i]
        i += 1
        if length == 0:
            return ".".join(labels).lower()
        if length & 0xC0:
            return None
        if i + length > len(packet):
            return None
        labels.append(packet[i:i + length].decode("ascii", "replace"))
        i += length
    return None


def upstreams_for(qname: str, cfg: ResolverConfig):
    name = qname.rstrip(".").lower()
    matched_suffix = None
    matches = []
    for suffix, ip, port in cfg.domain_upstreams:
        if name == suffix or name.endswith("." + suffix):
            if matched_suffix is None:
                matched_suffix = suffix
            elif suffix != matched_suffix:
                break
            item = (ip, port)
            if item not in matches:
                matches.append(item)
    if matches:
        return matches
    return cfg.default_upstreams


def _sockaddr(ip: str, port: int):
    family = socket.AF_INET6 if ":" in ip else socket.AF_INET
    return family, (ip, port)


def _udp_query(query: bytes, ip: str, port: int) -> bytes | None:
    family, addr = _sockaddr(ip, port)
    sock = socket.socket(family, socket.SOCK_DGRAM)
    sock.settimeout(UPSTREAM_TIMEOUT)
    try:
        sock.sendto(query, addr)
        data, _ = sock.recvfrom(65535)
        return data
    except OSError:
        return None
    finally:
        sock.close()


def _recv_exact(sock: socket.socket, count: int) -> bytes | None:
    chunks = []
    remaining = count
    while remaining > 0:
        try:
            chunk = sock.recv(remaining)
        except OSError:
            return None
        if not chunk:
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _tcp_query(query: bytes, ip: str, port: int) -> bytes | None:
    try:
        sock = socket.create_connection((ip, port), timeout=UPSTREAM_TIMEOUT)
    except OSError:
        return None
    try:
        sock.sendall(struct.pack("!H", len(query)) + query)
        header = _recv_exact(sock, 2)
        if not header:
            return None
        length = struct.unpack("!H", header)[0]
        return _recv_exact(sock, length)
    except OSError:
        return None
    finally:
        sock.close()


def query_upstream(query: bytes, ip: str, port: int) -> bytes | None:
    response = _udp_query(query, ip, port)
    if response and len(response) >= 4 and (response[2] & 0x02):
        tcp_response = _tcp_query(query, ip, port)
        if tcp_response:
            return tcp_response
    if response:
        return response
    return _tcp_query(query, ip, port)


def _question_end(packet: bytes):
    if len(packet) < 12:
        return None
    qdcount = struct.unpack("!H", packet[4:6])[0]
    if qdcount != 1:
        return None
    i = 12
    while i < len(packet):
        length = packet[i]
        i += 1
        if length == 0:
            if i + 4 > len(packet):
                return None
            return i + 4
        if length & 0xC0 or i + length > len(packet):
            return None
        i += length
    return None


def servfail(query: bytes) -> bytes | None:
    end = _question_end(query)
    if end is None:
        return None
    header = bytearray(query[:end])
    header[2] = (query[2] & 0x79) | 0x80
    header[3] = 0x82  # RA + SERVFAIL
    header[6:12] = b"\x00\x00\x00\x00\x00\x00"
    return bytes(header)


_last_no_upstream_log = 0.0
_no_upstream_lock = threading.Lock()


def _log_no_upstream(qname: str) -> None:
    global _last_no_upstream_log
    now = time.monotonic()
    with _no_upstream_lock:
        if now - _last_no_upstream_log < 5.0:
            return
        _last_no_upstream_log = now
    print(f"no upstream resolver for {qname or '<root>'}", file=sys.stderr, flush=True)


def _soft_failure(response: bytes | None) -> bool:
    """True for SERVFAIL/REFUSED so another upstream can still answer."""
    return bool(response) and len(response) >= 4 and (response[3] & 0x0F) in (2, 5)


def resolve_query(query: bytes) -> bytes | None:
    qname = parse_qname(query)
    if qname is None:
        return None
    cfg = CONFIG.get()
    upstreams = upstreams_for(qname, cfg)
    if not upstreams:
        _log_no_upstream(qname)
        return servfail(query)
    if len(upstreams) == 1:
        ip, port = upstreams[0]
        response = query_upstream(query, ip, port)
        return response or servfail(query)
    # Try multiple upstreams concurrently and return the first non-soft
    # failure, so one dead resolver cannot consume the whole stub timeout
    # budget. All waits share one deadline.
    deadline = time.monotonic() + UPSTREAM_TOTAL_TIMEOUT
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=len(upstreams))
    futures = [pool.submit(query_upstream, query, ip, port) for ip, port in upstreams]
    soft_response = None
    try:
        remaining = max(0.0, deadline - time.monotonic())
        try:
            for future in concurrent.futures.as_completed(futures, timeout=remaining):
                try:
                    response = future.result()
                except Exception:
                    response = None
                if not response:
                    continue
                if not _soft_failure(response):
                    return response
                if soft_response is None:
                    soft_response = response
        except concurrent.futures.TimeoutError:
            pass
        return soft_response or servfail(query)
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def handle_client(conn: socket.socket):
    try:
        conn.settimeout(10.0)
        while True:
            header = _recv_exact(conn, 2)
            if not header:
                return
            length = struct.unpack("!H", header)[0]
            query = _recv_exact(conn, length)
            if not query:
                return
            response = resolve_query(query)
            if not response:
                return
            conn.sendall(struct.pack("!H", len(response)) + response)
    except OSError:
        return
    finally:
        conn.close()


def serve(listen: str, port: int):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((listen, port))
    sock.listen(64)
    print(f"cbox-dns-proxy listening on {listen}:{port} (tcp)", flush=True)
    while True:
        conn, addr = sock.accept()
        thread = threading.Thread(target=handle_client, args=(conn,), daemon=True)
        thread.start()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5354)
    args = parser.parse_args()
    try:
        serve(args.listen, args.port)
    except KeyboardInterrupt:
        return 0
    except OSError as exc:
        print(f"cbox-dns-proxy: {exc}", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

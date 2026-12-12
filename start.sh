#!/bin/bash
set -e

echo "============================================"
echo "  gamdl — Hugging Face Spaces Startup"
echo "============================================"

# Wait for proxy if configured to ensure wrapper doesn't fail on cold boot
if [ -n "$ALL_PROXY" ] || [ -n "$HTTPS_PROXY" ]; then
    echo "Waiting for proxy to become ready..."
    for i in $(seq 1 20); do
        if python3 -c "import socket; s=socket.create_connection(('127.0.0.1', 9091), timeout=1); s.close()" 2>/dev/null; then
            echo "  ✓ Proxy is ready"
            break
        fi
        sleep 1
    done
fi

# Persist Wrapper session data inside /root/.gamdl/wrapper_data when /root/.gamdl is writable/mounted
WRAPPER_DIR="/app/Wrapper"
ROOTFS_MAIN="$WRAPPER_DIR/rootfs/system/bin/main"
WRAPPER_BIN="$WRAPPER_DIR/wrapper"
PERSIST_WRAPPER_DATA="/root/.gamdl/wrapper_data"

if [ -d "$WRAPPER_DIR/rootfs/data" ]; then
    mkdir -p "$PERSIST_WRAPPER_DATA" 2>/dev/null || true
    if [ ! -d "$PERSIST_WRAPPER_DATA/data/com.apple.android.music/files" ]; then
        cp -rn "$WRAPPER_DIR/rootfs/data/." "$PERSIST_WRAPPER_DATA/" 2>/dev/null || true
    fi
    ln -sfn "$PERSIST_WRAPPER_DATA" /data 2>/dev/null || true
fi

# Start a lightweight local DNS forwarder on 127.0.0.1:53 so Wrapper (which hardcodes
# Alibaba China DNS 223.5.5.5 and ignores /etc/resolv.conf) uses the container's real DNS.
if [ -f "/app/Wrapper/rootfs/system/bin/main" ]; then
    python3 - <<'PYEOF' || true
import ipaddress
import socket

upstreams = []
try:
    for line in open("/etc/resolv.conf"):
        parts = line.strip().split()
        if len(parts) >= 2 and parts[0] == "nameserver":
            try:
                ip = ipaddress.ip_address(parts[1])
                if not ip.is_loopback and ip.version == 4:
                    upstreams.append(str(ip))
            except ValueError:
                pass
except Exception:
    pass
ns = upstreams[0] if upstreams else "1.1.1.1"

main_path = "/app/Wrapper/rootfs/system/bin/main"
target_dns = b"1.1.1.1\x00\x00"
try:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 53))
    s.close()
    target_dns = b"127.0.0.1"
except Exception:
    pass

b = bytearray(open(main_path, "rb").read())
idx = b.find(b"223.5.5.5")
if idx != -1:
    b[idx:idx + 9] = target_dns
    open(main_path, "wb").write(b)
    label = target_dns.rstrip(b"\x00").decode()
    print(f"  ✓ Wrapper DNS patched: 223.5.5.5 -> {label} (upstream: {ns})")
PYEOF

    # Launch the persistent 127.0.0.1:53 -> IPv4 upstream UDP DNS forwarder in the background
    python3 - <<'PYEOF' >/dev/null 2>&1 &
import ipaddress, socket, threading

upstreams = []
v6_upstreams = []
try:
    for line in open("/etc/resolv.conf"):
        parts = line.strip().split()
        if len(parts) >= 2 and parts[0] == "nameserver":
            try:
                ip = ipaddress.ip_address(parts[1])
                if ip.is_loopback:
                    continue
                if ip.version == 4:
                    upstreams.append(str(ip))
                elif ip.version == 6:
                    v6_upstreams.append(str(ip))
            except ValueError:
                pass
except Exception:
    pass
for fallback in ("1.1.1.1", "8.8.8.8"):
    if fallback not in upstreams:
        upstreams.append(fallback)
all_upstreams = upstreams + v6_upstreams

sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", 53))

def handle(data, addr):
    for target in all_upstreams:
        up = None
        try:
            family = socket.AF_INET6 if ":" in target else socket.AF_INET
            up = socket.socket(family, socket.SOCK_DGRAM)
            up.settimeout(3.0)
            up.sendto(data, (target, 53))
            resp, _ = up.recvfrom(4096)
            sock.sendto(resp, addr)
            return
        except Exception:
            pass
        finally:
            if up is not None:
                try:
                    up.close()
                except Exception:
                    pass

while True:
    data, addr = sock.recvfrom(4096)
    threading.Thread(target=handle, args=(data, addr), daemon=True).start()
PYEOF
fi

# Start the Wrapper in the background (native /system/bin/main preferred for gVisor & speed)
export ANDROID_DATA="${ANDROID_DATA:-/data}"
export ANDROID_ROOT="${ANDROID_ROOT:-/system}"

if [ -f "/system/bin/main" ] && [ -f "/system/bin/linker64" ]; then
    echo "[1/3] Starting Wrapper natively (ports 10020, 20020, 30020)..."
    chmod +x /system/bin/main /system/bin/linker64 2>/dev/null || true
    (cd / && /system/bin/main -H 0.0.0.0 > /tmp/wrapper.log 2>&1) &
elif [ -f "$ROOTFS_MAIN" ] && command -v proot >/dev/null 2>&1; then
    echo "[1/3] Starting Wrapper via PRoot (ports 10020, 20020, 30020)..."
    mkdir -p "$WRAPPER_DIR/rootfs/dev" "$WRAPPER_DIR/rootfs/proc" "$WRAPPER_DIR/rootfs/sys"
    chmod +x "$ROOTFS_MAIN" "$WRAPPER_DIR/rootfs/system/bin/linker64" 2>/dev/null || true
    PROOT_NO_SECCOMP=1 proot -b /dev:/dev -b /proc:/proc -r "$WRAPPER_DIR/rootfs" -w / /system/bin/main -H 0.0.0.0 > /tmp/wrapper.log 2>&1 &
elif [ -x "$WRAPPER_BIN" ]; then
    echo "[1/3] Starting Wrapper via chroot binary (ports 10020, 20020, 30020)..."
    mkdir -p "$WRAPPER_DIR/rootfs/dev" "$WRAPPER_DIR/rootfs/proc" "$WRAPPER_DIR/rootfs/sys"
    mount --bind /dev "$WRAPPER_DIR/rootfs/dev" 2>/dev/null || true
    cd "$WRAPPER_DIR"
    ./wrapper -H 0.0.0.0 > /tmp/wrapper.log 2>&1 &
    cd /app
else
    echo "[1/3] Wrapper binary not found — skipping"
fi

if [ -f "/system/bin/main" ] || [ -f "$ROOTFS_MAIN" ] || [ -x "$WRAPPER_BIN" ]; then
    WRAPPER_OK=false
    for i in $(seq 1 20); do
        if python3 -c "import socket; s=socket.create_connection(('127.0.0.1', 30020), timeout=0.5); s.close()" 2>/dev/null; then
            echo "  ✓ Wrapper running and healthy on ports 10020, 20020, 30020"
            WRAPPER_OK=true
            break
        fi
        if grep -qE "No Active Subscription|end lease code 3063" /tmp/wrapper.log 2>/dev/null; then
            echo "  ! Wrapper Apple ID needs re-login (sign in via Settings -> Wrapper Sign In)"
            break
        fi
        sleep 0.5
    done
    if [ "$WRAPPER_OK" != "true" ]; then
        cat /tmp/wrapper.log 2>/dev/null || true
    fi
fi

# Keep glibc arenas tight so multi-threaded Python/ffmpeg/Wrapper don't hoard RSS
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"

# On gVisor / PaaS containers, /tmp is often RAM-backed tmpfs (counting against 1.5GB RAM).
# Redirect TMPDIR to a real disk-backed folder whenever /tmp is tmpfs.
TMP_FS_TYPE=$(stat -f -c %T /tmp 2>/dev/null || echo "")
if [ "$TMP_FS_TYPE" = "tmpfs" ]; then
    VAR_TMP_FS=$(stat -f -c %T /var/tmp 2>/dev/null || echo "")
    if [ -d /var/tmp ] && [ "$VAR_TMP_FS" != "tmpfs" ] && [ -w /var/tmp ]; then
        DISK_TMP="/var/tmp/gamdl_tmp"
    else
        DISK_TMP="/app/.gamdl_tmp"
    fi
    mkdir -p "$DISK_TMP" 2>/dev/null || true
    export TMPDIR="$DISK_TMP"
    export TEMP="$DISK_TMP"
    export TMP="$DISK_TMP"
    echo "  ✓ /tmp is tmpfs; using disk-backed TMPDIR=$TMPDIR"
fi

# Start auto-cleanup for old download temp files (every 5 minutes)
CLEAN_DIR="${TMPDIR:-/tmp}"
echo "[2/2] Starting auto-cleanup (cleaning stale $CLEAN_DIR/gamdl_* older than 60 min, every 5 min)..."
(while true; do
    for d in "$CLEAN_DIR"/gamdl_* /tmp/gamdl_*; do
        [ -d "$d" ] || continue
        base=$(basename "$d")
        case "$base" in
            gamdl_latest_*) continue ;;
        esac
        # Skip if the directory or any file inside was modified within the last 60 minutes
        if [ -z "$(find "$d" -mmin -60 -print -quit 2>/dev/null)" ]; then
            rm -rf "$d" 2>/dev/null || true
        fi
    done
    sleep 300
done) &

# Start the FastAPI backend
echo "[3/3] Starting Gamdl Backend on port ${PORT:-8000}..."
exec uvicorn server.main:app --host 0.0.0.0 --port "${PORT:-8000}" --workers 1 --no-server-header --proxy-headers

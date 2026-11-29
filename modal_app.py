r"""
Modal deployment entry point for amdlxd (gamdl backend + gVisor-optimized Wrapper).

Deploy:
    .\.venv\Scripts\modal.exe deploy modal_app.py

Re-login Wrapper Apple ID interactively on Modal (persisted in amdlxd-data volume):
    .\.venv\Scripts\modal.exe shell modal_app.py --cmd "/bin/bash"
    # Then inside the shell:
    ln -sfn /root/.gamdl/wrapper_data /data
    /system/bin/main -L "your_apple_id@email.com:your_password" -H 0.0.0.0
    # Once logged in ("listening 0.0.0.0:10020"), press Ctrl+C and type exit.
"""

import os
import shutil
import socket
import subprocess
import time
import modal

app = modal.App("amdlxd")

# Persistent volume for /root/.gamdl:
# - reserve_cookies.json (Accounts Pool)
# - web_config.json (Server settings)
# - wrapper_data/ (Wrapper FairPlay / Apple ID session files)
data_volume = modal.Volume.from_name("amdlxd-data", create_if_missing=True)

# Build from Dockerfile and ensure Bionic libc.so is patched for gVisor's /dev/urandom
# (gVisor returns ENOTTY on ioctl(RNDGETENTCNT = 0x80045200), causing unpatched Bionic to SIGKILL).
image = (
    modal.Image.from_dockerfile("Dockerfile", context_dir=".")
    .run_commands(
        'python3 -c "p=\'/app/Wrapper/rootfs/system/lib64/libc.so\'; '
        'b=bytearray(open(p,\'rb\').read()); '
        'pat=bytes.fromhex(\'be0052048089efe82b80feff83f8ff7449\'); '
        'i=b.find(pat); '
        'b[i+15:i+17]=(b\'\\x90\\x90\' if i!=-1 else b\'\'); '
        'open(p,\'wb\').write(b) if i!=-1 else None"',
        "ln -sfn /app/Wrapper/rootfs/system /system",
        "chmod +x /app/Wrapper/rootfs/system/bin/main /app/Wrapper/rootfs/system/bin/linker64 2>/dev/null || true",
    )
)

_SECRETS = (
    [modal.Secret.from_name("amdlxd-secrets")]
    if os.environ.get("USE_MODAL_SECRET", "").lower() in ("1", "true")
    else []
)


def _prepare_persistent_wrapper_data() -> None:
    """Seed /root/.gamdl/wrapper_data from image on first boot and symlink /data -> it."""
    persisted_data = "/root/.gamdl/wrapper_data"
    seed_data = "/app/Wrapper/rootfs/data"
    marker = os.path.join(persisted_data, "data", "com.apple.android.music", "files")
    if not os.path.isdir(marker) and os.path.isdir(seed_data):
        shutil.copytree(seed_data, persisted_data, dirs_exist_ok=True)
    else:
        os.makedirs(persisted_data, exist_ok=True)

    # Point /data to the persistent Modal Volume directory
    try:
        if os.path.islink("/data") or os.path.exists("/data"):
            if os.path.islink("/data"):
                os.unlink("/data")
            else:
                shutil.rmtree("/data", ignore_errors=True)
        os.symlink(persisted_data, "/data")
    except Exception as e:
        print(f"Warning: could not symlink /data -> {persisted_data}: {e}")


def _wait_for_port(port: int, timeout_s: float = 12.0) -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return True
        except OSError:
            if os.path.isfile("/tmp/wrapper.log"):
                try:
                    wlog = open("/tmp/wrapper.log", "r", errors="ignore").read()
                    if "No Active Subscription" in wlog or "end lease code 3063" in wlog:
                        print("Wrapper notice: Apple ID in /data has no active Apple Music subscription.")
                        return False
                except Exception:
                    pass
            time.sleep(0.4)
    return False


def _start_wrapper() -> None:
    """Launch Wrapper natively inside Modal's gVisor container."""
    native_main = "/system/bin/main"
    if not os.path.isfile(native_main):
        return

    env = os.environ.copy()
    env["ANDROID_DATA"] = "/data"
    env["ANDROID_ROOT"] = "/system"

    with open("/tmp/wrapper.log", "wb") as log_f:
        subprocess.Popen(
            [native_main, "-H", "0.0.0.0"],
            cwd="/",
            env=env,
            stdout=log_f,
            stderr=subprocess.STDOUT,
        )

    if _wait_for_port(30020, timeout_s=12.0):
        print("Wrapper started natively on ports 10020, 20020, 30020")
    else:
        print("Wrapper did not bind port 30020 yet; check /tmp/wrapper.log")


@app.function(
    image=image,
    cpu=(0.125, 2.0),      # Reserve tiny 0.125 core idle baseline; burst up to 2.0 cores during downloads
    memory=(256, 2048),    # Reserve 256 MiB idle baseline; burst up to 2 GiB during downloads
    max_containers=1,      # Keep in-memory download jobs & SSE streams on one container
    scaledown_window=60,   # Scale down to $0 just 60s after last request
    timeout=900,           # Allow up to 15 min for large album/video downloads
    volumes={"/root/.gamdl": data_volume},
    secrets=_SECRETS,
)
@modal.concurrent(max_inputs=100)
@modal.web_server(8000, startup_timeout=60)
def web():
    os.chdir("/app")
    _prepare_persistent_wrapper_data()
    _start_wrapper()
    subprocess.Popen(
        [
            "uvicorn",
            "server.main:app",
            "--host", "0.0.0.0",
            "--port", "8000",
            "--workers", "1",
            "--no-server-header",
            "--proxy-headers",
        ],
        cwd="/app",
    )

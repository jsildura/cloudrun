"""
Modal deployment entry point for amdlxd (gamdl backend + Wrapper).

Deploy:
    pip install modal
    modal setup
    modal deploy modal_app.py

Optional secrets (create in Modal Dashboard -> Secrets -> Custom -> "amdlxd-secrets"):
    CLOUD_MODE=true
    R2_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
    R2_ACCESS_KEY=...
    R2_SECRET_KEY=...
    R2_BUCKET=gamdl-files
    RESERVE_COOKIES_PASSCODE=...
"""

import os
import socket
import subprocess
import time
import modal

app = modal.App("amdlxd")

# Build directly from the existing Dockerfile and symlink Wrapper's rootfs
# so /system/bin/main runs natively inside Modal's gVisor sandbox without proot/ptrace.
image = (
    modal.Image.from_dockerfile("Dockerfile", context_dir=".")
    .run_commands(
        "ln -sfn /app/Wrapper/rootfs/system /system",
        "ln -sfn /app/Wrapper/rootfs/data /data",
        "chmod +x /app/Wrapper/rootfs/system/bin/main /app/Wrapper/rootfs/system/bin/linker64 2>/dev/null || true",
    )
)

# Set USE_MODAL_SECRET=1 when deploying if you created the "amdlxd-secrets" Secret in Modal Dashboard
_SECRETS = (
    [modal.Secret.from_name("amdlxd-secrets")]
    if os.environ.get("USE_MODAL_SECRET", "").lower() in ("1", "true")
    else []
)


def _wait_for_port(port: int, timeout_s: float = 12.0) -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.3)
    return False


def _start_wrapper() -> None:
    """Launch Wrapper daemon on ports 10020/20020/30020 (native first, proot fallback)."""
    native_main = "/system/bin/main"
    if os.path.isfile(native_main):
        with open("/tmp/wrapper.log", "wb") as log_f:
            subprocess.Popen(
                [native_main, "-H", "0.0.0.0"],
                cwd="/",
                stdout=log_f,
                stderr=subprocess.STDOUT,
            )
        if _wait_for_port(30020, timeout_s=10.0):
            print("Wrapper started natively on ports 10020, 20020, 30020")
            return

    # Fallback to proot if native execution did not bind port 30020
    rootfs_main = "/app/Wrapper/rootfs/system/bin/main"
    if os.path.isfile(rootfs_main):
        env = os.environ.copy()
        env["PROOT_NO_SECCOMP"] = "1"
        with open("/tmp/wrapper.log", "wb") as log_f:
            subprocess.Popen(
                [
                    "proot",
                    "-b", "/dev:/dev",
                    "-b", "/proc:/proc",
                    "-r", "/app/Wrapper/rootfs",
                    "-w", "/",
                    "/system/bin/main",
                    "-H", "0.0.0.0",
                ],
                env=env,
                stdout=log_f,
                stderr=subprocess.STDOUT,
            )
        if _wait_for_port(30020, timeout_s=10.0):
            print("Wrapper started via proot on ports 10020, 20020, 30020")
            return
        print("WARNING: Wrapper did not bind port 30020; check /tmp/wrapper.log")


@app.function(
    image=image,
    cpu=2.0,
    memory=2048,           # 2 GB RAM (4x Render Free)
    max_containers=1,      # Keep in-memory download jobs & SSE streams on one container
    scaledown_window=300,  # Stay warm 5 min after last request, then scale to $0
    timeout=900,           # Allow up to 15 min for large album/video downloads
    secrets=_SECRETS,
)
@modal.concurrent(max_inputs=100)
@modal.web_server(8000, startup_timeout=60)
def web():
    os.chdir("/app")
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

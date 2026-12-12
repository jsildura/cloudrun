"""
FastAPI application entry point for the gamdl web server.
Serves both the REST API and the static frontend.
"""

import asyncio
import logging
import os
import random
import httpx
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from . import api_routes, sse_routes
from .config import load_config, save_config, ServerConfig
from .storage import CloudStorage

logger = logging.getLogger(__name__)

# Set up logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
)

_CLEANUP_INTERVAL = 60  # seconds

_WARP_KEEPALIVE_INTERVAL = 270  # ~4.5 minutes base interval


async def _warp_keepalive_loop() -> None:
    """Send a lightweight request through the WARP proxy to prevent the
    WireGuard tunnel from dropping its session keys during periods of inactivity.

    Uses Cloudflare's native diagnostic endpoint with randomized jitter and realistic
    browser headers to keep the tunnel warm without emitting bot signals to Apple Music.
    """
    proxy_url = (
        os.environ.get("HTTPS_PROXY")
        or os.environ.get("https_proxy")
        or os.environ.get("ALL_PROXY")
        or os.environ.get("all_proxy")
        or os.environ.get("HTTP_PROXY")
        or os.environ.get("http_proxy")
    )
    if not proxy_url:
        logger.info("WARP keepalive: no proxy configured, skipping")
        return

    target_url = "https://www.cloudflare.com/cdn-cgi/trace"
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/137.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    }

    while True:
        # Randomized jitter (240s - 300s) to avoid deterministic clockwork frequency signatures
        jitter = random.randint(-30, 30)
        sleep_duration = max(60, _WARP_KEEPALIVE_INTERVAL + jitter)
        await asyncio.sleep(sleep_duration)

        try:
            async with httpx.AsyncClient(
                proxy=proxy_url,
                headers=headers,
                timeout=10.0,
            ) as client:
                start = asyncio.get_event_loop().time()
                response = await client.get(target_url)
                elapsed_ms = int((asyncio.get_event_loop().time() - start) * 1000)
                is_warp = "warp=on" in response.text or "warp=plus" in response.text
                status_extra = " [WARP active]" if is_warp else ""
                logger.info(
                    "WARP keepalive: tunnel alive (HTTP %s, %dms)%s",
                    response.status_code, elapsed_ms, status_extra,
                )
        except Exception as e:
            logger.warning(
                "WARP keepalive: tunnel check failed (%s) — will retry", e
            )


_WRAPPER_WATCHDOG_INTERVAL = 60  # Check wrapper health every 60 seconds
_WRAPPER_WATCHDOG_FAILURE_THRESHOLD = 2  # 2 consecutive failed health checks trigger auto-restart


async def _wrapper_watchdog_loop() -> None:
    """Background watchdog: monitors Wrapper ports 10020 and 30020.
    If the wrapper daemon crashes, hangs, or enters a dead socket state,
    it automatically recycles the process to maintain zero-touch reliability.
    """
    # Wait 30 seconds after server startup before running health checks
    await asyncio.sleep(30)

    # Check if wrapper or rootfs binary exists before starting watchdog
    wrapper_bin = "/app/Wrapper/wrapper"
    rootfs_main = "/app/Wrapper/rootfs/system/bin/main"
    if not os.path.isfile(wrapper_bin) and not os.path.isfile(rootfs_main):
        logger.warning("Wrapper binaries not found — watchdog disabled")
        return

    consecutive_failures = 0
    while True:
        await asyncio.sleep(_WRAPPER_WATCHDOG_INTERVAL)
        try:
            # Skip watchdog checks while user is completing interactive Wrapper login / 2FA
            import time as _time
            login_proc = getattr(api_routes, "_wrapper_login_proc", None)
            if (
                _time.time() - getattr(api_routes, "_wrapper_login_in_progress", 0.0) < 180
                or (login_proc is not None and login_proc.poll() is None)
            ):
                continue

            # If Wrapper already exited from a broken/unauthenticated session (SIGSEGV / No Active Subscription),
            # do not spam restarts every 2 minutes until user signs in cleanly.
            if os.path.isfile("/tmp/wrapper.log"):
                try:
                    with open("/tmp/wrapper.log", "r", errors="ignore") as _wf:
                        _wlog = _wf.read()
                    if (
                        "Fatal signal" in _wlog
                        or "No Active Subscription" in _wlog
                        or "end lease code 3063" in _wlog
                    ):
                        if not await asyncio.get_event_loop().run_in_executor(
                            None, api_routes.check_wrapper_healthy
                        ):
                            continue
                except Exception:
                    pass

            # Run synchronous health check in thread executor
            is_healthy = await asyncio.get_event_loop().run_in_executor(
                None, api_routes.check_wrapper_healthy
            )

            if is_healthy:
                if consecutive_failures > 0:
                    logger.info("Wrapper watchdog: Wrapper returned to healthy state")
                consecutive_failures = 0
            else:
                consecutive_failures += 1
                logger.warning(
                    "Wrapper watchdog: Wrapper health check failed (%d/%d)",
                    consecutive_failures,
                    _WRAPPER_WATCHDOG_FAILURE_THRESHOLD,
                )

                if consecutive_failures >= _WRAPPER_WATCHDOG_FAILURE_THRESHOLD:
                    logger.error(
                        "Wrapper watchdog: Health check failed %d times in a row. "
                        "Auto-restarting Wrapper daemon...",
                        consecutive_failures,
                    )
                    restart_res = await asyncio.get_event_loop().run_in_executor(
                        None, api_routes.do_wrapper_restart
                    )
                    logger.info("Wrapper watchdog restart result: %s", restart_res)
                    consecutive_failures = 0
                    # Give it extra time to stabilize before next check
                    await asyncio.sleep(15)
        except Exception:
            logger.exception("Wrapper watchdog error (non-fatal)")


async def _periodic_cleanup_loop() -> None:
    """Background loop: runs every 60s to evict stale jobs and free disk/RAM."""
    while True:
        await asyncio.sleep(_CLEANUP_INTERVAL)
        try:
            await api_routes.run_periodic_cleanup()
            # Check for zombie jobs holding semaphore slots
            from .download_manager import check_semaphore_health
            check_semaphore_health()
        except Exception:
            logger.exception("Periodic cleanup error (non-fatal)")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize on startup, cleanup on shutdown."""
    logger.info("Starting gamdl web server...")

    # Load config
    config = load_config()
    save_config(config)  # Ensure file exists with defaults

    # Initialize cloud storage if cloud_mode is enabled
    if config.cloud_mode and config.r2_endpoint and config.r2_access_key:
        storage = CloudStorage(
            endpoint=config.r2_endpoint,
            access_key=config.r2_access_key,
            secret_key=config.r2_secret_key,
            bucket=config.r2_bucket,
        )
        api_routes.cloud_storage = storage
        logger.info(f"Cloud storage initialized (bucket: {config.r2_bucket})")
    else:
        api_routes.cloud_storage = None
        if config.cloud_mode:
            logger.warning(
                "cloud_mode=True but R2 credentials are incomplete. "
                "Cloud storage disabled."
            )

    # Initialize Reserve Cookies Manager
    from .reserve_cookies import ReserveCookiesManager
    reserve_mgr = ReserveCookiesManager(cloud_storage=api_routes.cloud_storage)
    reserve_mgr._load()
    api_routes.reserve_manager = reserve_mgr
    logger.info("RCM Initialized")

    # SSE routes import per-user DMs from api_routes directly — no injection needed.

    # Start background cleanup loop (safety net for abandoned sessions)
    cleanup_task = asyncio.create_task(_periodic_cleanup_loop())
    logger.info("Background cleanup loop started (every %ds)", _CLEANUP_INTERVAL)

    # Start WARP tunnel keep-alive heartbeat
    keepalive_task = asyncio.create_task(_warp_keepalive_loop())
    logger.info("WARP keepalive loop started (base: %ds with jitter)", _WARP_KEEPALIVE_INTERVAL)

    # Start Wrapper auto-restart watchdog
    wrapper_watchdog_task = asyncio.create_task(_wrapper_watchdog_loop())
    logger.info(
        "Wrapper watchdog loop started (every %ds, threshold: %d)",
        _WRAPPER_WATCHDOG_INTERVAL,
        _WRAPPER_WATCHDOG_FAILURE_THRESHOLD,
    )

    yield

    # Cancel background tasks
    cleanup_task.cancel()
    keepalive_task.cancel()
    wrapper_watchdog_task.cancel()
    for task in (cleanup_task, keepalive_task, wrapper_watchdog_task):
        try:
            await task
        except asyncio.CancelledError:
            pass
    logger.info("Shutting down gamdl web server...")


app = FastAPI(
    title="Gamdl Web",
    description="Web interface for Gamdl — Apple Music Downloader",
    version="1.0.0",
    lifespan=lifespan,
)

import os

# Base origins
origins = [
    "http://localhost:8080",        # Local dev
    "http://localhost:3000",        # Local dev (alt port)
    "http://127.0.0.1:8080",       # Local dev
    "https://gamdl.pages.dev",      # Production Cloudflare Pages default
    "https://amdlxd.pages.dev",     # Production Cloudflare Pages
    "https://amdlxd.stormygenesis.workers.dev",  # Cloudflare Workers
]

# Add custom origins from environment (for Cloudflare Pages custom domains)
if os.environ.get("CORS_ORIGINS"):
    custom_origins = [o.strip() for o in os.environ["CORS_ORIGINS"].split(",")]
    origins.extend(custom_origins)

# CORS — allow specific origins for cross-origin frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_origin_regex=r"^https://([a-zA-Z0-9-]+\.)*pages\.dev$|^https://([a-zA-Z0-9-]+\.)*stormygenesis\.workers\.dev$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)

# Mount API routes
app.include_router(api_routes.router)
app.include_router(sse_routes.router)

# Determine paths
_server_dir = Path(__file__).parent
_web_dir = _server_dir.parent / "web"


# Serve frontend
if _web_dir.exists():
    app.mount(
        "/css",
        StaticFiles(directory=str(_web_dir / "css")),
        name="css",
    )
    app.mount(
        "/js",
        StaticFiles(directory=str(_web_dir / "js")),
        name="js",
    )


@app.get("/health")
@app.get("/api/health")
async def health():
    return {"status": "ok"}


@app.get("/")
async def serve_index():
    index_path = _web_dir / "index.html"
    if index_path.exists():
        return FileResponse(str(index_path), media_type="text/html")
    return {"message": "Gamdl Web API is running. Frontend not found."}


@app.get("/favicon.ico")
async def favicon():
    favicon_path = _web_dir / "favicon.ico"
    if favicon_path.exists():
        return FileResponse(str(favicon_path))
    # Return 404 instead of 204 with body (204 must not have a message body)
    raise HTTPException(status_code=404, detail="Favicon not found")

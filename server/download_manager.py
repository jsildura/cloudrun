"""
Async download manager.
Wraps gamdl's AppleMusicDownloader to manage a queue of download jobs
with real-time progress tracking via SSE broadcast.
"""

import asyncio
import base64
import ctypes
import gc
import hashlib
import json
import logging
import os
import random
import re
import shutil
import tempfile
import time
import traceback
import uuid
import zipfile
from dataclasses import dataclass, field, replace
from pathlib import Path

import httpx
import m3u8

from gamdl.api import AppleMusicApi, ItunesApi
from gamdl.downloader import (
    AppleMusicBaseDownloader,
    AppleMusicDownloader,
    AppleMusicMusicVideoDownloader,
    AppleMusicSongDownloader,
    AppleMusicUploadedVideoDownloader,
    DownloadItem,
    DownloadMode,
    RemuxFormatMusicVideo,
    RemuxMode,
)
from gamdl.interface import (
    AppleMusicInterface,
    AppleMusicMusicVideoInterface,
    AppleMusicSongInterface,
    AppleMusicUploadedVideoInterface,
    CoverFormat,
    MusicVideoCodec,
    MusicVideoResolution,
    SongCodec,
    SyncedLyricsFormat,
    UploadedVideoQuality,
)
from gamdl.downloader.exceptions import MediaFileExists
from gamdl.downloader.constants import (
    ALBUM_MEDIA_TYPE,
    PLAYLIST_MEDIA_TYPE,
    VALID_URL_PATTERN,
)
from gamdl.interface.constants import SONG_CODEC_REGEX_MAP
from gamdl.utils import GamdlError

from .audio_verifier import IntegrityVerificationError, verify_media_file
from .streaming_zip import inspect_job_archive

_MAX_PREVIEW_KEY_CHECK_TRACKS = 60
_PREVIEW_M3U8_TIMEOUT_S = 5.0
_PREVIEW_M3U8_CONCURRENCY = 10


def _extract_has_session_key_ids(m3u8_text: str, song_codec: str) -> bool:
    """Inspect an enhanced HLS master playlist for AUDIO-SESSION-KEY-IDS."""
    m3u8_data = m3u8.loads(m3u8_text).data

    asset_metadata: dict = {}
    for item in m3u8_data.get("session_data", []):
        if item.get("data_id") == "com.apple.hls.audioAssetMetadata" and item.get("value"):
            try:
                decoded = base64.b64decode(item["value"]).decode("utf-8")
                parsed = json.loads(decoded)
                if isinstance(parsed, dict):
                    asset_metadata = parsed
            except Exception:
                asset_metadata = {}
            break

    if not asset_metadata:
        return False

    codec_regex = SONG_CODEC_REGEX_MAP.get(song_codec)
    if codec_regex:
        pattern = re.compile(codec_regex)
        matching = [
            p
            for p in m3u8_data.get("playlists", [])
            if pattern.fullmatch((p.get("stream_info") or {}).get("audio") or "")
        ]
        if not matching:
            return False
        best = max(
            matching,
            key=lambda p: (p.get("stream_info") or {}).get("average_bandwidth") or 0,
        )
        variant_id = (best.get("stream_info") or {}).get("audio")
        meta = asset_metadata.get(variant_id)
        return bool(isinstance(meta, dict) and meta.get("AUDIO-SESSION-KEY-IDS"))

    return any(
        bool(isinstance(meta, dict) and meta.get("AUDIO-SESSION-KEY-IDS"))
        for meta in asset_metadata.values()
    )


async def _check_tracks_session_key_ids(
    tracks_data: list[dict], song_codec: str
) -> list[bool | None]:
    """Concurrently check track enhancedHls playlists for AUDIO-SESSION-KEY-IDS."""
    results: list[bool | None] = [None] * len(tracks_data)
    targets: list[tuple[int, str]] = []

    for idx, track in enumerate(tracks_data):
        if idx >= _MAX_PREVIEW_KEY_CHECK_TRACKS:
            break
        if track.get("type") == "music-videos":
            continue
        enhanced_hls = (
            (track.get("attributes") or {})
            .get("extendedAssetUrls", {})
            .get("enhancedHls")
        )
        if not enhanced_hls:
            results[idx] = False
            continue
        targets.append((idx, enhanced_hls))

    if not targets:
        return results

    sem = asyncio.Semaphore(_PREVIEW_M3U8_CONCURRENCY)
    async with httpx.AsyncClient(timeout=_PREVIEW_M3U8_TIMEOUT_S) as client:

        async def _probe(track_idx: int, m3u8_url: str) -> None:
            async with sem:
                try:
                    resp = await client.get(m3u8_url)
                    if resp.status_code == 200 and resp.text:
                        results[track_idx] = _extract_has_session_key_ids(
                            resp.text, song_codec
                        )
                except Exception:
                    pass

        await asyncio.gather(*(_probe(idx, u) for idx, u in targets))

    return results
from .config import ServerConfig
from .models import DownloadJob, DownloadStage, PreviewResponse, PreviewTrack, TrackProgress

logger = logging.getLogger(__name__)


# Global concurrency semaphore — default 1 active download job at a time to stay
# well below 1.5 GB free-tier container RAM limits during ALAC/video jobs
_download_semaphore = asyncio.Semaphore(max(1, int(os.environ.get("MAX_CONCURRENT_JOBS", "1"))))


def _trim_memory() -> None:
    """Force Python GC and ask glibc to return freed arena pages to the OS."""
    gc.collect()
    if os.name == "posix":
        try:
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except Exception:
            pass

# Ordered list of (job_id, DownloadJob) tuples currently waiting for a slot
_waiting_jobs: list[tuple[str, object]] = []

# Minimum free disk space (bytes) required to start a download (1 GB emergency threshold)
_MIN_FREE_DISK_BYTES = 1024 * 1024 * 1024  # 1 GB

# How long to keep completed jobs in memory before eviction (safety net)
_STALE_JOB_TTL = 1800  # 30 minutes — primary cleanup is event-driven from frontend

# Tracks which jobs currently hold a semaphore slot and their progress
# Key = job_id, Value = timestamp when the slot was acquired
_active_jobs: dict[str, float] = {}

# Maximum idle time (seconds) with zero track activity before watchdog force-cancels
_MAX_JOB_IDLE_TIME = 300  # 5 minutes of complete inactivity


class DownloadManager:
    """Manages download jobs with progress tracking and SSE broadcast."""

    def __init__(self) -> None:
        self.jobs: dict[str, DownloadJob] = {}
        self._job_configs: dict[str, ServerConfig] = {}
        self._job_temp_dirs: dict[str, str] = {}  # job_id -> temp dir path
        self._job_tasks: dict[str, asyncio.Task] = {}  # job_id -> asyncio.Task
        self._job_finish_times: dict[str, float] = {}  # job_id -> completion timestamp
        self._ws_clients: set[asyncio.Queue] = set()
        self._apple_music_api: AppleMusicApi | None = None
        self._itunes_api: ItunesApi | None = None
        self._config: ServerConfig | None = None
        self._task: asyncio.Task | None = None
        self._queue: asyncio.Queue = asyncio.Queue()
        self._storage = None  # CloudStorage instance (set when cloud_mode=True)
        self._current_token: str | None = None  # User's raw token for R2 key prefixing
        self._preview_cache: dict[str, tuple[float, PreviewResponse]] = {}
        self.PREVIEW_CACHE_TTL = 600  # 10 minutes
        self._job_download_queues: dict[str, list] = {}  # job_id -> cached download queue
        self._latest_download: dict | None = None  # info about single most recent completed download
        self._token_hash: str = "default"
        self._auth_lock = asyncio.Lock()
        self._latest_lock = asyncio.Lock()
        self._active_zip_streams: dict[str, int] = {}
        self._pending_cleanup_jobs: set[str] = set()
        self._zip_grace_until: dict[str, float] = {}

    def set_storage(self, storage) -> None:
        """Set the CloudStorage instance for R2 uploads."""
        self._storage = storage

    def set_token(self, token: str) -> None:
        """Set the current user's raw token (used for R2 object key prefix and latest download)."""
        self._current_token = token
        if token:
            self._token_hash = hashlib.sha256(token.encode()).hexdigest()[:16]
        else:
            self._token_hash = "default"

    @property
    def is_authenticated(self) -> bool:
        return self._apple_music_api is not None

    @property
    def has_subscription(self) -> bool:
        if self._apple_music_api is None:
            return False
        return self._apple_music_api.active_subscription

    @property
    def has_restrictions(self) -> dict | None:
        if self._apple_music_api is None:
            return None
        return self._apple_music_api.account_restrictions

    @property
    def storefront(self) -> str | None:
        if self._apple_music_api is None:
            return None
        return self._apple_music_api.storefront

    async def authenticate(self, config: ServerConfig) -> dict:
        """Initialize Apple Music API from cookies or wrapper."""
        async with self._auth_lock:
            self._config = config
            try:
                if config.use_wrapper:
                    self._apple_music_api = await AppleMusicApi.create_from_wrapper(
                        wrapper_account_url=config.wrapper_account_url,
                        language=config.language,
                    )
                else:
                    self._apple_music_api = await AppleMusicApi.create_from_netscape_cookies(
                        cookies_path=config.cookies_path,
                        language=config.language,
                    )

                self._itunes_api = ItunesApi(
                    self._apple_music_api.storefront,
                    self._apple_music_api.language,
                )

                return {
                    "authenticated": True,
                    "active_subscription": self._apple_music_api.active_subscription,
                    "account_restrictions": self._apple_music_api.account_restrictions,
                    "storefront": self._apple_music_api.storefront,
                }
            except Exception as e:
                logger.error(f"Authentication failed: {e}")
                self._apple_music_api = None
                self._itunes_api = None
                raise

    async def authenticate_from_token(self, token: str, language: str = "en-US") -> dict:
        """Authenticate using a raw media-user-token (from client-side cookie parsing).

        Instead of reading cookies from disk, this accepts the token directly
        as extracted by the browser-side AuthStorage module.
        """
        async with self._auth_lock:
            if self._apple_music_api is not None and self._current_token == token:
                return {
                    "authenticated": True,
                    "active_subscription": self._apple_music_api.active_subscription,
                    "account_restrictions": self._apple_music_api.account_restrictions,
                    "storefront": self._apple_music_api.storefront,
                }
            try:
                self._apple_music_api = await AppleMusicApi.create(
                    media_user_token=token,
                    language=language,
                )

                self._itunes_api = ItunesApi(
                    self._apple_music_api.storefront,
                    self._apple_music_api.language,
                )

                return {
                    "authenticated": True,
                    "active_subscription": self._apple_music_api.active_subscription,
                    "account_restrictions": self._apple_music_api.account_restrictions,
                    "storefront": self._apple_music_api.storefront,
                }
            except Exception as e:
                logger.error(f"Token authentication failed: {e}")
                self._apple_music_api = None
                self._itunes_api = None
                raise

    def _get_output_dir_for_job(self, job_id: str, url: str | None = None) -> str:
        """Get or create the output directory for a job.
        For collections (albums/playlists), uses a deterministic folder name based on
        storefront/media-id so retries and re-downloads can resume existing tracks.
        """
        if job_id in self._job_temp_dirs:
            return self._job_temp_dirs[job_id]

        if url:
            match = VALID_URL_PATTERN.match(url)
            if match:
                groups = match.groupdict()
                url_type = groups.get("type") or groups.get("library_type")
                # Single songs within album have sub_id -> keep per-job folder
                if not groups.get("sub_id") and (url_type in ALBUM_MEDIA_TYPE or url_type in PLAYLIST_MEDIA_TYPE):
                    media_id = groups.get("id") or groups.get("library_id") or "collection"
                    safe_id = "".join(c for c in media_id if c.isalnum() or c in ("-", "_"))[:40]
                    dir_path = Path(tempfile.gettempdir()) / f"gamdl_cache_{url_type}_{safe_id}"
                    dir_path.mkdir(parents=True, exist_ok=True)
                    self._job_temp_dirs[job_id] = str(dir_path)
                    logger.info("Using deterministic cache directory for %s %s: %s", url_type, media_id, dir_path)
                    return str(dir_path)

        temp_dir = tempfile.mkdtemp(prefix=f"gamdl_{job_id[:8]}_")
        self._job_temp_dirs[job_id] = temp_dir
        return temp_dir

    def _build_downloader(self, config: ServerConfig, job_id: str | None = None, url: str | None = None) -> AppleMusicDownloader:
        """Build a full gamdl downloader from the current config."""
        interface = AppleMusicInterface(
            self._apple_music_api,
            self._itunes_api,
        )
        song_interface = AppleMusicSongInterface(interface)
        music_video_interface = AppleMusicMusicVideoInterface(interface)
        uploaded_video_interface = AppleMusicUploadedVideoInterface(interface)

        # Use a temp directory so files aren't saved to the user's visible filesystem.
        # Files are served via the browser save dialog instead.
        if job_id:
            output_path = self._get_output_dir_for_job(job_id, url=url or (self.jobs.get(job_id).url if job_id in self.jobs else None))
        else:
            output_path = config.output_path

        # Only use wrapper for non-legacy codecs that actually need it.
        # Legacy codecs (aac-legacy, aac-he-legacy) always use mp4decrypt/ffmpeg
        # and don't benefit from the wrapper — passing use_wrapper=True for them
        # can cause the blob fetch / save dialog to fail silently.
        effective_use_wrapper = config.use_wrapper
        if config.song_codec in ("aac-legacy", "aac-he-legacy"):
            effective_use_wrapper = False
            if config.use_wrapper:
                logger.info(
                    "Legacy codec '%s' selected — overriding use_wrapper to False",
                    config.song_codec,
                )
        elif effective_use_wrapper and config.song_codec != "alac":
            from . import api_routes
            if not api_routes.check_wrapper_healthy():
                effective_use_wrapper = False
                logger.info(
                    "Wrapper offline for codec '%s' — falling back to built-in Widevine CDM",
                    config.song_codec,
                )

        base_downloader = AppleMusicBaseDownloader(
            output_path=output_path,
            temp_path=config.temp_path,
            wvd_path=config.wvd_path,
            overwrite=config.overwrite,
            save_cover=config.save_cover,
            save_playlist=config.save_playlist,
            nm3u8dlre_path=config.nm3u8dlre_path,
            mp4decrypt_path=config.mp4decrypt_path,
            ffmpeg_path=config.ffmpeg_path,
            mp4box_path=config.mp4box_path,
            use_wrapper=effective_use_wrapper,
            wrapper_decrypt_ip=config.wrapper_decrypt_ip,
            download_mode=DownloadMode(config.download_mode),
            remux_mode=RemuxMode(config.remux_mode),
            cover_format=CoverFormat(config.cover_format),
            album_folder_template=config.album_folder_template,
            compilation_folder_template=config.compilation_folder_template,
            no_album_folder_template=config.no_album_folder_template,
            single_disc_file_template=config.single_disc_file_template,
            multi_disc_file_template=config.multi_disc_file_template,
            no_album_file_template=config.no_album_file_template,
            playlist_file_template=config.playlist_file_template,
            date_tag_template=config.date_tag_template,
            exclude_tags=config.exclude_tags if config.exclude_tags else None,
            cover_size=config.cover_size,
            truncate=config.truncate,
            silent=True,
            playlist_mode=config.playlist_mode,
        )
        song_downloader = AppleMusicSongDownloader(
            base_downloader=base_downloader,
            interface=song_interface,
            codec=SongCodec(config.song_codec),
            synced_lyrics_format=SyncedLyricsFormat(config.synced_lyrics_format),
            no_synced_lyrics=config.no_synced_lyrics,
            synced_lyrics_only=config.synced_lyrics_only,
            save_synced_lyrics=config.save_synced_lyrics,
            use_album_date=config.use_album_date,
            fetch_extra_tags=config.fetch_extra_tags,
            playlist_mode=config.playlist_mode,
        )
        music_video_downloader = AppleMusicMusicVideoDownloader(
            base_downloader=base_downloader,
            interface=music_video_interface,
            codec_priority=[
                MusicVideoCodec(c) for c in config.music_video_codec_priority
            ],
            remux_format=RemuxFormatMusicVideo(config.music_video_remux_format),
            resolution=MusicVideoResolution(config.music_video_resolution),
            playlist_mode=config.playlist_mode,
            video_quality=config.music_video_video_quality,
            audio_quality=config.music_video_audio_quality,
            audio_preference=config.music_video_audio_preference,
        )
        uploaded_video_downloader = AppleMusicUploadedVideoDownloader(
            base_downloader=base_downloader,
            interface=uploaded_video_interface,
            quality=UploadedVideoQuality(config.uploaded_video_quality),
        )
        downloader = AppleMusicDownloader(
            interface=interface,
            base_downloader=base_downloader,
            song_downloader=song_downloader,
            music_video_downloader=music_video_downloader,
            uploaded_video_downloader=uploaded_video_downloader,
        )
        return downloader

        # Verify & finalize each track cleanly
    def _extract_item_media_context(self, download_item) -> tuple[int | None, bool]:
        """Return (expected_duration_ms, is_video) from a DownloadItem."""
        meta = getattr(download_item, "media_metadata", None) or {}
        attrs = meta.get("attributes") or {}
        raw_dur = attrs.get("durationInMillis")
        try:
            dur_ms = int(raw_dur) if raw_dur else None
        except (TypeError, ValueError):
            dur_ms = None
        is_video = meta.get("type") in ("music-videos", "uploaded-videos")
        return dur_ms, is_video

    async def _verify_cached_track(
        self,
        media_path: Path,
        download_item,
        config: ServerConfig,
        effective_codec: str | None = None,
    ):
        """Run fast Tier 1 integrity check before reusing an existing cached track.
        Deletes the file if it fails verification so the caller can re-download cleanly.
        """
        expected_ms, is_video = self._extract_item_media_context(download_item)
        res = await verify_media_file(
            media_path,
            mode=config.verify_integrity,
            effective_codec=None if is_video else (effective_codec or config.song_codec),
            use_wrapper=config.use_wrapper,
            expected_duration_ms=expected_ms,
            is_video=is_video,
            ffmpeg_path=config.ffmpeg_path,
            force_fast_only=True,
        )
        if not res.ok:
            logger.warning(
                "Cached track %s failed integrity check (%s) — removing",
                media_path,
                res.error_reason,
            )
            media_path.unlink(missing_ok=True)
        return res

    def _populate_track_artifacts(
        self,
        job: DownloadJob,
        track_index: int,
        job_id: str,
        output_path: str | Path | None,
        download_item,
        config: ServerConfig,
        audio_spec: str | None = None,
        verified: bool = False,
    ) -> None:
        """Attach file path, relative path, lyrics, cover, and optional cloud upload to TrackProgress."""
        track = job.tracks[track_index]
        out_p = Path(output_path) if output_path else None
        track.file_path = str(out_p) if out_p else None
        track.verified = verified
        track.audio_spec = audio_spec
        track.stage_detail = None
        track.error_message = None

        if out_p:
            try:
                temp_dir = self._job_temp_dirs.get(job_id)
                if temp_dir:
                    track.relative_path = str(
                        out_p.resolve().relative_to(Path(temp_dir).resolve())
                    )
            except ValueError:
                pass

        lyrics_raw = getattr(download_item, "synced_lyrics_path", None)
        if lyrics_raw:
            lyrics_path = Path(lyrics_raw)
            if lyrics_path.exists():
                track.synced_lyrics_file_path = str(lyrics_path)

        cover_raw = getattr(download_item, "cover_path", None)
        if cover_raw:
            cover_path = Path(cover_raw)
            if cover_path.exists():
                track.cover_file_path = str(cover_path)

        track.stage = DownloadStage.DONE

    def _upload_job_archive_to_cloud(
        self,
        job_id: str,
        config: ServerConfig,
    ) -> bool:
        """Upload the finished single file or uncompressed album ZIP to S3/R2/B2.

        Sets job.cloud_download_url and job.cloud_filename on success.
        """
        if not (config.cloud_mode and self._storage and self._current_token):
            return False

        job = self.jobs.get(job_id)
        if not job:
            return False

        entries, filename, is_zip = inspect_job_archive(
            job, self._job_temp_dirs.get(job_id), config
        )
        if not entries:
            return False

        object_key = self._storage.object_key(
            user_token=self._current_token,
            job_id=job_id,
            filename=filename,
        )

        if not is_zip:
            self._storage.upload_file(entries[0][1], object_key)
        else:
            temp_dir = self._job_temp_dirs.get(job_id)
            if temp_dir and Path(temp_dir).is_dir():
                zip_path = Path(temp_dir) / f"__cloud_bundle_{job_id}.zip"
            else:
                fd, tmp_name = tempfile.mkstemp(prefix=f"amdlxd_{job_id}_", suffix=".zip")
                os.close(fd)
                zip_path = Path(tmp_name)
            try:
                with zipfile.ZipFile(
                    zip_path,
                    mode="w",
                    compression=zipfile.ZIP_STORED,
                    allowZip64=True,
                ) as zf:
                    for arcname, disk_path in entries:
                        zf.write(disk_path, arcname=arcname)
                self._storage.upload_file(zip_path, object_key)
            finally:
                zip_path.unlink(missing_ok=True)

        job.cloud_download_url = self._storage.get_signed_url(
            object_key,
            filename=filename,
        )
        job.cloud_filename = filename
        logger.info("Job %s uploaded cloud bundle '%s' (%s)", job_id, filename, "zip" if is_zip else "single")
        return True

    async def _verify_and_finalize_track(
        self,
        job: DownloadJob,
        track_index: int,
        result_item,
        download_item,
        config: ServerConfig,
        job_id: str,
        effective_codec: str | None = None,
    ) -> None:
        """Verify downloaded audio/video stream integrity before finalizing and uploading."""
        track = job.tracks[track_index]
        output_path = getattr(result_item, "final_path", None)

        if output_path and not config.synced_lyrics_only:
            out_p = Path(output_path)
            if config.verify_integrity != "off":
                track.stage = DownloadStage.VERIFYING
                track.stage_detail = "Checking audio stream…"
                await self._broadcast_job(job)

            expected_ms, is_video = self._extract_item_media_context(download_item)
            res = await verify_media_file(
                out_p,
                mode=config.verify_integrity,
                effective_codec=None if is_video else (effective_codec or config.song_codec),
                use_wrapper=config.use_wrapper,
                expected_duration_ms=expected_ms,
                is_video=is_video,
                ffmpeg_path=config.ffmpeg_path,
                check_silence=config.verify_silence,
            )
            if not res.ok:
                out_p.unlink(missing_ok=True)
                track.file_path = None
                track.verified = False
                track.audio_spec = None
                raise IntegrityVerificationError(
                    f"Verification failed: {res.error_reason}"
                )

            self._populate_track_artifacts(
                job=job,
                track_index=track_index,
                job_id=job_id,
                output_path=out_p,
                download_item=result_item,
                config=config,
                audio_spec=res.audio_spec,
                verified=res.tier_run in ("fast", "deep"),
            )
            logger.info(
                "Track %d/%d done: file_path=%s verified=%s spec=%s",
                track_index + 1,
                len(job.tracks),
                out_p,
                track.verified,
                track.audio_spec,
            )
        else:
            self._populate_track_artifacts(
                job=job,
                track_index=track_index,
                job_id=job_id,
                output_path=output_path,
                download_item=result_item,
                config=config,
            )
            if not output_path:
                logger.warning(
                    "Track %d/%d done with no audio final_path (synced_lyrics_only=%s)",
                    track_index + 1,
                    len(job.tracks),
                    config.synced_lyrics_only,
                )

    async def _download_single_track_with_retries(
        self,
        job: DownloadJob,
        track_index: int,
        download_item,
        download_queue: list,
        downloader: AppleMusicDownloader,
        config: ServerConfig,
        job_id: str,
        log_prefix: str = "Track",
    ) -> None:
        """Execute a single track download with cache check, stream verification, retries, and fallback."""
        track = job.tracks[track_index]

        # Pre-check if valid track already exists on disk (resumed collections)
        final_p = Path(download_item.final_path) if getattr(download_item, "final_path", None) else None
        if final_p and final_p.exists() and final_p.stat().st_size > 1024:
            cached_res = await self._verify_cached_track(final_p, download_item, config)
            if cached_res.ok:
                logger.info(
                    "%s %d/%d already exists on disk (%d bytes): %s — reusing file",
                    log_prefix, track_index + 1, len(download_queue), final_p.stat().st_size, final_p,
                )
                self._populate_track_artifacts(
                    job=job,
                    track_index=track_index,
                    job_id=job_id,
                    output_path=final_p,
                    download_item=download_item,
                    config=config,
                    audio_spec=cached_res.audio_spec,
                    verified=cached_res.tier_run in ("fast", "deep"),
                )
                job.last_active_time = time.time()
                await self._broadcast_job(job)
                return

        track.stage = DownloadStage.DOWNLOADING
        track.error_message = None
        await self._broadcast_job(job)

        max_retries = 3
        retry_delays = [10, 30, 60]
        _used_fallback = False
        _integrity_retried = False
        _cleared_corrupt_cache = False
        on_progress = self._make_progress_handler(job, track_index)

        for attempt in range(max_retries + 1):
            job.last_active_time = time.time()
            try:
                result_item = await downloader.download(download_item, on_progress=on_progress)
                await self._verify_and_finalize_track(
                    job=job,
                    track_index=track_index,
                    result_item=result_item,
                    download_item=download_item,
                    config=config,
                    job_id=job_id,
                )
                return
            except MediaFileExists as e:
                media_p = Path(e.media_path)
                cached_res = await self._verify_cached_track(media_p, download_item, config)
                if cached_res.ok:
                    logger.info(
                        "%s %d/%d file already exists: %s — reusing file",
                        log_prefix, track_index + 1, len(download_queue), e.media_path,
                    )
                    self._populate_track_artifacts(
                        job=job,
                        track_index=track_index,
                        job_id=job_id,
                        output_path=media_p,
                        download_item=download_item,
                        config=config,
                        audio_spec=cached_res.audio_spec,
                        verified=cached_res.tier_run in ("fast", "deep"),
                    )
                    return
                if not _cleared_corrupt_cache:
                    _cleared_corrupt_cache = True
                    continue
                track.stage = DownloadStage.ERROR
                track.error_message = f"Cached track verification failed: {cached_res.error_reason}"
                return
            except IntegrityVerificationError as e:
                error_msg = str(e)
                if not _integrity_retried:
                    _integrity_retried = True
                    logger.warning("%s %d %s — retrying download once", log_prefix, track_index + 1, error_msg)
                    track.stage = DownloadStage.DOWNLOADING
                    track.error_message = f"{error_msg}, re-downloading..."
                    await self._broadcast_job(job)
                    await asyncio.sleep(2)
                    track.error_message = None
                    continue

                if (
                    not _used_fallback
                    and config.codec_fallback
                    and config.song_codec not in ("aac-legacy", "aac-he-legacy")
                ):
                    _used_fallback = True
                    fallback_item = await self._execute_codec_fallback(
                        job=job,
                        track_index=track_index,
                        download_item=download_item,
                        config=config,
                        job_id=job_id,
                    )
                    if fallback_item:
                        download_queue[track_index] = fallback_item
                        return

                track.stage = DownloadStage.ERROR
                track.stage_detail = None
                track.error_message = error_msg
                logger.warning("%s %d failed verification: %s", log_prefix, track_index + 1, error_msg)
                return
            except (GamdlError, Exception) as e:
                error_msg = str(e)
                is_rate_limit = "429" in error_msg
                is_conn_error = isinstance(e, (ConnectionResetError, ConnectionError, TimeoutError, OSError)) or isinstance(
                    getattr(e, "__cause__", None),
                    (ConnectionResetError, ConnectionError, TimeoutError, OSError),
                )
                if (is_rate_limit or is_conn_error) and attempt < max_retries:
                    delay = retry_delays[attempt] if is_rate_limit else [2, 5, 10][attempt]
                    reason = "Rate limited" if is_rate_limit else "Connection error"
                    logger.warning(
                        "%s on track %d, retrying in %ds (attempt %d/%d)",
                        reason, track_index + 1, delay, attempt + 1, max_retries,
                    )
                    track.error_message = f"{reason}, retrying in {delay}s..."
                    await self._broadcast_job(job)
                    await asyncio.sleep(delay)
                    track.error_message = None
                    continue

                if (
                    not _used_fallback
                    and config.codec_fallback
                    and config.song_codec not in ("aac-legacy", "aac-he-legacy")
                ):
                    _used_fallback = True
                    fallback_item = await self._execute_codec_fallback(
                        job=job,
                        track_index=track_index,
                        download_item=download_item,
                        config=config,
                        job_id=job_id,
                    )
                    if fallback_item:
                        download_queue[track_index] = fallback_item
                        return

                track.stage = DownloadStage.ERROR
                track.stage_detail = None
                track.error_message = error_msg
                logger.warning("%s %d failed: %s", log_prefix, track_index + 1, e)
                return

    def _is_collection_url(self, url: str) -> bool:
        """Return True if *url* points to an album or playlist (not a single song/video)."""
        from gamdl.downloader.constants import (
            ALBUM_MEDIA_TYPE,
            PLAYLIST_MEDIA_TYPE,
            VALID_URL_PATTERN,
        )
        match = VALID_URL_PATTERN.match(url)
        if not match:
            return False
        groups = match.groupdict()
        url_type = groups.get("type") or groups.get("library_type")
        # sub_id means a specific song inside an album URL
        if groups.get("sub_id"):
            return False
        return url_type in ALBUM_MEDIA_TYPE or url_type in PLAYLIST_MEDIA_TYPE

    async def preview_url(self, url: str, config: ServerConfig) -> PreviewResponse:
        """Fetch metadata for a URL without downloading. Returns preview info."""
        from gamdl.downloader.constants import (
            ALBUM_MEDIA_TYPE,
            MUSIC_VIDEO_MEDIA_TYPE,
            PLAYLIST_MEDIA_TYPE,
            SONG_MEDIA_TYPE,
            VALID_URL_PATTERN,
        )

        # --- Cache logic ---
        cache_key = f"{url}:{config.exclude_videos}:{config.song_codec}"

        # Cleanup expired entries
        now = time.time()
        expired = [k for k, (ts, _) in self._preview_cache.items() if now - ts > self.PREVIEW_CACHE_TTL]
        for k in expired:
            del self._preview_cache[k]

        # Cache hit
        if cache_key in self._preview_cache:
            logger.info("[Preview] Cache hit for %s", url)
            return self._preview_cache[cache_key][1]

        logger.info("[Preview] Cache miss for %s — fetching from API", url)

        if not self._apple_music_api:
            raise ValueError("Not authenticated")

        # Parse URL
        match = VALID_URL_PATTERN.match(url)
        if not match:
            raise ValueError(f'Invalid Apple Music URL: "{url}"')

        groups = match.groupdict()
        url_type = groups.get("type") or groups.get("library_type")
        media_id = groups.get("sub_id") or groups.get("id") or groups.get("library_id")
        is_library = groups.get("library_id") is not None

        # If sub_id is present, it's a song within an album URL
        if groups.get("sub_id"):
            url_type = "song"

        api = self._apple_music_api
        response = None
        media_type = ""

        if url_type in SONG_MEDIA_TYPE:
            response = await api.get_song(media_id, extend="extendedAssetUrls,editorialVideo")
            media_type = "song"
        elif url_type in ALBUM_MEDIA_TYPE:
            if is_library:
                response = await api.get_library_album(media_id)
            else:
                response = await api.get_album(media_id, extend="extendedAssetUrls,editorialVideo")
            media_type = "album"
        elif url_type in PLAYLIST_MEDIA_TYPE:
            if is_library:
                response = await api.get_library_playlist(media_id)
            else:
                response = await api.get_playlist(media_id, extend="extendedAssetUrls,editorialVideo")
            media_type = "playlist"
        elif url_type in MUSIC_VIDEO_MEDIA_TYPE:
            response = await api.get_music_video(media_id)
            media_type = "music-video"
        else:
            raise ValueError(f'Unsupported URL type: "{url_type}"')

        if not response or not response.get("data"):
            raise ValueError(f'No metadata found for "{url}"')

        data = response["data"][0]
        attrs = data.get("attributes", {})

        # Extract artwork URL (600px for preview display)
        artwork = attrs.get("artwork", {})
        artwork_url = ""
        if artwork and artwork.get("url"):
            artwork_url = (
                artwork["url"]
                .replace("{w}", "600")
                .replace("{h}", "600")
            )

        # Extract genre and year
        genre_names = attrs.get("genreNames", [])
        genre = genre_names[0] if genre_names else ""
        release_date = attrs.get("releaseDate", "")
        year = release_date[:4] if release_date else ""

        # Extract animated artwork URL (HLS video) if available
        editorial_video = attrs.get("editorialVideo", {})
        animated_artwork_url = ""
        # Prefer square variant for our 1:1 artwork container
        for variant in ("motionSquareVideo1x1", "motionDetailSquare"):
            vid = editorial_video.get(variant, {})
            if vid.get("video"):
                animated_artwork_url = vid["video"]
                break

        # Build track list
        tracks = []
        total_duration_ms = 0

        # Dolby Atmos: use album-level audioTraits (matches Apple Music behaviour)
        album_audio_traits = attrs.get("audioTraits", [])
        has_dolby_atmos = "atmos" in album_audio_traits

        if media_type == "song":
            # Single song — one track
            duration = attrs.get("durationInMillis", 0)
            total_duration_ms = duration
            song_audio_traits = attrs.get("audioTraits", [])
            song_previews = attrs.get("previews", [])
            song_preview_url = song_previews[0].get("url", "") if song_previews else ""
            key_flags = await _check_tracks_session_key_ids([data], config.song_codec)
            tracks.append(PreviewTrack(
                track_number=1,
                title=attrs.get("name", "Unknown"),
                artist=attrs.get("artistName", "Unknown"),
                duration_ms=duration,
                is_explicit=attrs.get("contentRating", "") == "explicit",
                has_dolby_atmos="atmos" in song_audio_traits,
                is_lossless="lossless" in song_audio_traits or "hi-res-lossless" in song_audio_traits,
                has_session_key_ids=key_flags[0],
                preview_url=song_preview_url,
            ))
        else:
            # Album or playlist — extract tracks from relationships
            relationships = data.get("relationships", {})
            tracks_data = relationships.get("tracks", {}).get("data", [])

            # Filter out music-video tracks when the setting is enabled
            if config.exclude_videos:
                tracks_data = [
                    t for t in tracks_data if t.get("type") != "music-videos"
                ]

            key_flags = await _check_tracks_session_key_ids(
                tracks_data, config.song_codec
            )

            for i, track in enumerate(tracks_data):
                t_attrs = track.get("attributes", {})
                duration = t_attrs.get("durationInMillis", 0)
                total_duration_ms += duration
                t_audio_traits = t_attrs.get("audioTraits", [])
                t_previews = t_attrs.get("previews", [])
                t_preview_url = t_previews[0].get("url", "") if t_previews else ""
                tracks.append(PreviewTrack(
                    track_number=i + 1,
                    title=t_attrs.get("name", "Unknown"),
                    artist=t_attrs.get("artistName", "Unknown"),
                    duration_ms=duration,
                    is_explicit=t_attrs.get("contentRating", "") == "explicit",
                    is_video=track.get("type") == "music-videos",
                    has_dolby_atmos="atmos" in t_audio_traits,
                    is_lossless="lossless" in t_audio_traits or "hi-res-lossless" in t_audio_traits,
                    has_session_key_ids=key_flags[i],
                    preview_url=t_preview_url,
                ))

        # Extract album/playlist description or editorial notes
        description = ""
        editorial_notes = attrs.get("editorialNotes") or {}
        desc_attr = attrs.get("description") or {}

        if isinstance(desc_attr, dict):
            description = desc_attr.get("standard") or desc_attr.get("short") or ""
        elif isinstance(desc_attr, str):
            description = desc_attr

        if not description and isinstance(editorial_notes, dict):
            description = editorial_notes.get("standard") or editorial_notes.get("short") or ""
        elif not description and isinstance(editorial_notes, str):
            description = editorial_notes

        response = PreviewResponse(
            url=url,
            media_type=media_type,
            title=attrs.get("name", "Unknown"),
            artist=attrs.get("artistName") or attrs.get("curatorName") or "Unknown",
            genre=genre,
            year=year,
            release_date=release_date,
            description=description,
            track_count=len(tracks),
            total_duration_ms=total_duration_ms,
            copyright=attrs.get("copyright", ""),
            artwork_url=artwork_url,
            animated_artwork_url=animated_artwork_url,
            is_explicit=attrs.get("contentRating", "") == "explicit",
            has_dolby_atmos=has_dolby_atmos,
            tracks=tracks,
        )

        # Store in cache
        self._preview_cache[cache_key] = (time.time(), response)
        return response

    def begin_zip_stream(self, job_id: str) -> None:
        """Mark a ZIP stream active so deferred cleanup/eviction waits until transfer finishes."""
        self._active_zip_streams[job_id] = self._active_zip_streams.get(job_id, 0) + 1

    def end_zip_stream(self, job_id: str) -> None:
        """Decrement active ZIP stream count and run deferred cleanup if pending."""
        remaining = max(0, self._active_zip_streams.get(job_id, 1) - 1)
        if remaining == 0:
            self._active_zip_streams.pop(job_id, None)
            if job_id in self._pending_cleanup_jobs:
                self._pending_cleanup_jobs.discard(job_id)
                self._cleanup_job(job_id)
        else:
            self._active_zip_streams[job_id] = remaining

    def extend_zip_grace(self, job_id: str, seconds: float = 900.0) -> None:
        """Extend cleanup grace window when a ZIP download ticket is issued."""
        deadline = time.time() + seconds
        if deadline > self._zip_grace_until.get(job_id, 0.0):
            self._zip_grace_until[job_id] = deadline

    def _cleanup_job(self, job_id: str) -> None:
        """Remove temp directory and in-memory caches for a completed job."""
        if self._active_zip_streams.get(job_id, 0) > 0:
            self._pending_cleanup_jobs.add(job_id)
            logger.info("Deferring cleanup for job %s (active ZIP stream)", job_id)
            return

        remaining_grace = self._zip_grace_until.get(job_id, 0.0) - time.time()
        if remaining_grace > 0:
            try:
                loop = asyncio.get_running_loop()
                loop.call_later(
                    remaining_grace,
                    lambda jid=job_id: self._cleanup_job(jid),
                )
                logger.info(
                    "Extending cleanup for job %s by %.0fs (ZIP grace window)",
                    job_id,
                    remaining_grace,
                )
                return
            except RuntimeError:
                pass

        self._zip_grace_until.pop(job_id, None)
        self._pending_cleanup_jobs.discard(job_id)

        # Clean up any animated artwork / playlist cover files saved outside or inside temp_dir
        job = self.jobs.get(job_id)
        if job:
            for art_raw in job.animated_artwork_paths or []:
                try:
                    if art_raw:
                        Path(art_raw).unlink(missing_ok=True)
                except OSError:
                    pass
            if getattr(job, "playlist_cover_path", None):
                try:
                    Path(job.playlist_cover_path).unlink(missing_ok=True)
                except OSError:
                    pass
        for art_p in Path(tempfile.gettempdir()).glob(f"artwork_{job_id}*"):
            try:
                if art_p.is_file():
                    art_p.unlink(missing_ok=True)
            except OSError:
                pass

        # Remove temp directory from disk (preserve gamdl_cache_* deterministic directories for resumed downloads)
        temp_dir = self._job_temp_dirs.pop(job_id, None)
        if temp_dir:
            dir_name = Path(temp_dir).name
            if dir_name.startswith("gamdl_cache_"):
                logger.info("Preserving collection cache directory for job %s: %s", job_id, temp_dir)
            else:
                try:
                    shutil.rmtree(temp_dir, ignore_errors=True)
                    logger.info("Cleaned up temp dir for job %s: %s", job_id, temp_dir)
                except Exception as e:
                    logger.warning("Failed to clean temp dir %s: %s", temp_dir, e)

        # Remove cached download queue (can be large)
        self._job_download_queues.pop(job_id, None)

        # Remove stored config
        self._job_configs.pop(job_id, None)

        # Remove task reference
        self._job_tasks.pop(job_id, None)

    def _evict_stale_jobs(self) -> None:
        """Remove completed/cancelled/errored jobs older than _STALE_JOB_TTL."""
        now = time.time()
        stale_ids = [
            jid for jid, ts in self._job_finish_times.items()
            if now - ts > _STALE_JOB_TTL
            and self._active_zip_streams.get(jid, 0) == 0
            and now >= self._zip_grace_until.get(jid, 0.0)
        ]
        for jid in stale_ids:
            self._cleanup_job(jid)
            self.jobs.pop(jid, None)
            self._job_finish_times.pop(jid, None)
            logger.info("Evicted stale job %s", jid)

    def _clear_previous_latest_file(self) -> None:
        """Remove previously retained latest download file from disk."""
        token_h = getattr(self, "_token_hash", "default")
        latest_dir = Path(tempfile.gettempdir()) / f"gamdl_latest_{token_h}"
        if latest_dir.exists():
            try:
                shutil.rmtree(latest_dir, ignore_errors=True)
                logger.info("Cleaned up previous latest download dir: %s", latest_dir)
            except Exception as e:
                logger.warning("Failed to clean latest download dir %s: %s", latest_dir, e)
        self._latest_download = None

    def _save_latest_completed_file(self, job_id: str, config: ServerConfig, url: str) -> None:
        """Package and retain the single most recent completed download file on the server."""
        job = self.jobs.get(job_id)
        if not job or not job.tracks:
            return

        done_tracks = [
            t for t in job.tracks
            if t.stage == DownloadStage.DONE and t.file_path and Path(t.file_path).exists()
        ]
        if not done_tracks:
            return

        self._clear_previous_latest_file()

        token_h = getattr(self, "_token_hash", "default")
        latest_dir = Path(tempfile.gettempdir()) / f"gamdl_latest_{token_h}"
        latest_dir.mkdir(parents=True, exist_ok=True)

        first_track = done_tracks[0]
        title = first_track.title or "Audio"
        artist = first_track.artist or "Unknown"
        album = first_track.album or title

        url_type = "song"
        if url:
            match = VALID_URL_PATTERN.match(url)
            if match:
                g = match.groupdict()
                url_type = g.get("type") or g.get("library_type") or "song"

        # Build clean filename matching the frontend template:
        # e.g. "Eclipse - Delta Goodrem.zip" or "Eurovision 2026.zip"
        if url_type in ("album", "albums"):
            base_title = album if album else title
            if artist and artist != "Unknown" and artist.lower() not in base_title.lower():
                clean_name = f"{base_title} - {artist}"
            else:
                clean_name = base_title
        elif url_type in ("playlist", "playlists"):
            clean_name = title
        else:
            if artist and artist != "Unknown" and artist.lower() not in title.lower():
                clean_name = f"{title} - {artist}"
            else:
                clean_name = title or album or "Download"

        clean_name = "".join(
            c for c in clean_name
            if c.isalnum() or c in (" ", "-", "_", ".", "(", ")", "[", "]")
        ).strip()
        if not clean_name:
            clean_name = "Download"
        dest_filename = f"{clean_name}.zip"
        dest_path = latest_dir / dest_filename

        try:
            temp_dir = self._job_temp_dirs.get(job_id)
            base_dir = Path(temp_dir) if temp_dir and Path(temp_dir).exists() else Path(first_track.file_path).parent

            # Collect all output files produced by this job
            all_files = []
            if base_dir.exists():
                for root, _, files in os.walk(base_dir):
                    for file in files:
                        file_p = Path(root) / file
                        if file_p.is_file() and not file_p.name.endswith(".tmp") and file_p != dest_path:
                            all_files.append(file_p)
            else:
                for t in done_tracks:
                    if t.file_path and Path(t.file_path).is_file():
                        all_files.append(Path(t.file_path))

            # Check for animated artwork video in tempdir
            for art_p in Path(tempfile.gettempdir()).glob(f"artwork_{job_id}*"):
                if art_p.is_file() and art_p not in all_files:
                    all_files.append(art_p)

            # Check if single track with NO companion files (no cover, no lyrics, no extra files)
            is_single_track = (len(done_tracks) == 1 and url_type in ("song", "music-video", "post"))
            has_companion_files = len(all_files) > 1 or any(
                f.suffix.lower() in (".lrc", ".ttml", ".jpg", ".jpeg", ".png", ".webp") or f.name.startswith("artwork_")
                for f in all_files
            )

            if is_single_track and not has_companion_files and all_files:
                # Standalone single track with no companion files — do NOT zip
                src_file = all_files[0]
                dest_filename = src_file.name
                dest_path = latest_dir / dest_filename
                shutil.copy2(src_file, dest_path)
                self._latest_download = {
                    "job_id": job_id,
                    "filename": dest_filename,
                    "file_path": str(dest_path),
                    "title": title,
                    "artist": artist,
                    "type": url_type,
                    "size": dest_path.stat().st_size,
                    "timestamp": time.time(),
                }
                logger.info("Retained unzipped single track: %s (%d bytes)", dest_path, self._latest_download["size"])
                return

            with zipfile.ZipFile(dest_path, "w", zipfile.ZIP_STORED) as zf:
                added_paths = set()
                if base_dir.exists():
                    for root, _, files in os.walk(base_dir):
                        for file in files:
                            file_p = Path(root) / file
                            if file_p.exists() and file_p != dest_path:
                                try:
                                    rel_p = str(file_p.relative_to(base_dir)).replace("\\", "/")
                                    if rel_p not in added_paths:
                                        zf.write(file_p, arcname=rel_p)
                                        added_paths.add(rel_p)
                                except Exception:
                                    if file_p.name not in added_paths:
                                        zf.write(file_p, arcname=file_p.name)
                                        added_paths.add(file_p.name)

                # Also check for individual done tracks not in base_dir
                for t in done_tracks:
                    p = Path(t.file_path)
                    if p.exists():
                        arc_name = (t.relative_path or p.name).replace("\\", "/")
                        if arc_name not in added_paths:
                            zf.write(p, arcname=arc_name)
                            added_paths.add(arc_name)

                # Check for animated artwork video in tempdir
                for art_p in Path(tempfile.gettempdir()).glob(f"artwork_{job_id}*"):
                    if art_p.is_file() and art_p.name not in added_paths:
                        zf.write(art_p, arcname=art_p.name)
                        added_paths.add(art_p.name)

            self._latest_download = {
                "job_id": job_id,
                "filename": dest_filename,
                "file_path": str(dest_path),
                "title": clean_name,
                "artist": artist,
                "type": url_type,
                "size": dest_path.stat().st_size,
                "timestamp": time.time(),
            }
            logger.info("Retained latest ZIP bundle: %s (%d bytes)", dest_path, self._latest_download["size"])
        except Exception as e:
            logger.error("Failed to create latest ZIP bundle: %s", e)

    def get_latest_download(self) -> dict | None:
        """Get info about the most recent completed download file."""
        if not self._latest_download:
            return None
        p = self._latest_download.get("file_path")
        if not p or not os.path.isfile(p):
            self._latest_download = None
            return None
        return self._latest_download

    @classmethod
    def _emergency_cleanup_tmp(cls) -> None:
        """Emergency cleanup: remove orphaned gamdl temp directories older than 2 minutes in temp dir."""
        temp_dir = tempfile.gettempdir()
        logger.warning("Low disk space detected! Running emergency cleanup pass on %s...", temp_dir)
        now = time.time()

        # Collect temp directories belonging to active/in-flight jobs to prevent deleting them
        active_dirs: set[str] = set()
        try:
            from . import api_routes
            for dm in api_routes._user_managers.values():
                for jid, j in dm.jobs.items():
                    if j.stage in (
                        DownloadStage.QUEUED,
                        DownloadStage.PARSING,
                        DownloadStage.PREPARING,
                        DownloadStage.DOWNLOADING,
                    ):
                        td = dm._job_temp_dirs.get(jid)
                        if td:
                            active_dirs.add(os.path.abspath(td))
        except Exception:
            pass

        try:
            for item in Path(temp_dir).glob("gamdl_*"):
                try:
                    # Preserve deterministic cache directories and latest download bundles
                    if item.name.startswith("gamdl_cache_") or item.name.startswith("gamdl_latest_"):
                        continue
                    if os.path.abspath(str(item)) in active_dirs:
                        continue
                    if item.is_dir() and (now - item.stat().st_mtime > 120):
                        shutil.rmtree(item, ignore_errors=True)
                    elif item.is_file() and (now - item.stat().st_mtime > 120):
                        item.unlink(missing_ok=True)
                except Exception:
                    pass
            # Also clean orphan artwork files
            for item in Path(temp_dir).glob("artwork_*.mp4"):
                try:
                    if item.is_file() and (now - item.stat().st_mtime > 120):
                        item.unlink(missing_ok=True)
                except Exception:
                    pass
        except Exception as e:
            logger.error("Emergency cleanup error: %s", e)

    @classmethod
    def _check_disk_space(cls) -> bool:
        """Return True if there is at least 1GB of free space in temp dir.
        If space is low, automatically executes an immediate emergency cleanup pass
        to reclaim disk space before rejecting the job.
        """
        temp_dir = tempfile.gettempdir()
        try:
            usage = shutil.disk_usage(temp_dir)
            if usage.free < _MIN_FREE_DISK_BYTES:
                cls._emergency_cleanup_tmp()
                usage = shutil.disk_usage(temp_dir)
            return usage.free >= _MIN_FREE_DISK_BYTES
        except Exception:
            return True  # If we can't check, allow the download

    async def submit_download(self, url: str, config: ServerConfig, selected_tracks: list[int] | None = None) -> DownloadJob:
        """Submit a new download job. Returns the job immediately."""
        # Evict old completed jobs to free memory
        self._evict_stale_jobs()

        # Pre-check disk space (1GB emergency threshold)
        if not self._check_disk_space():
            free_mb = round(shutil.disk_usage(tempfile.gettempdir()).free / 1048576)
            raise ValueError(
                f"Server disk space is critically low ({free_mb} MB available, 1024 MB required). "
                "An emergency cleanup pass was executed. Please wait for active downloads to finish and try again."
            )

        # Note: Do not purge previous latest file on submit — concurrent jobs would race;
        # _save_latest_completed_file replaces it atomically under _latest_lock on completion.

        job_id = str(uuid.uuid4())[:8]
        job = DownloadJob(
            job_id=job_id,
            url=url,
            stage=DownloadStage.QUEUED,
            selected_tracks=selected_tracks,
        )
        self.jobs[job_id] = job
        self._job_configs[job_id] = config
        await self._broadcast({"type": "job_created", "data": job.model_dump()})

        # Start processing in the background and track the task
        task = asyncio.create_task(self._process_job(job_id, url, config))
        self._job_tasks[job_id] = task
        return job

    async def _probe_connectivity(self) -> bool:
        """Send a quick test request through the proxy to verify the
        WARP tunnel is alive and ready to handle download traffic.

        Uses Cloudflare's diagnostic trace endpoint with realistic browser headers
        to wake up the WireGuard tunnel without generating suspicious bot traffic
        to Apple Music's API endpoints.
        """
        import httpx as _httpx

        proxy_url = (
            os.environ.get("HTTPS_PROXY")
            or os.environ.get("https_proxy")
            or os.environ.get("ALL_PROXY")
            or os.environ.get("all_proxy")
            or os.environ.get("HTTP_PROXY")
            or os.environ.get("http_proxy")
        )
        if not proxy_url:
            # No proxy configured — assume direct connectivity is fine
            return True

        target_url = "https://www.cloudflare.com/cdn-cgi/trace"
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/137.0.0.0 Safari/537.36"
            ),
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        }
        max_attempts = 3
        delay_between = 2  # seconds

        for attempt in range(1, max_attempts + 1):
            try:
                async with _httpx.AsyncClient(
                    proxy=proxy_url,
                    headers=headers,
                    timeout=10.0,
                ) as client:
                    response = await client.get(target_url)
                    if response.status_code == 200:
                        is_warp = "warp=on" in response.text or "warp=plus" in response.text
                        logger.info(
                            "Connectivity probe succeeded (attempt %d/%d, HTTP %s, WARP=%s)",
                            attempt, max_attempts, response.status_code, is_warp,
                        )
                        return True
            except Exception as e:
                logger.warning(
                    "Connectivity probe failed (attempt %d/%d): %s",
                    attempt, max_attempts, e,
                )
                if attempt < max_attempts:
                    await asyncio.sleep(delay_between)

        logger.error("Connectivity probe failed after %d attempts", max_attempts)
        return False

    @staticmethod
    def _get_jittered_delay(base_delay: float) -> float:
        """Calculate inter-track delay with natural micro-jitter around user's base setting.

        If base_delay <= 0, returns 0.0 (disabled).
        Otherwise adds a ±10-15% natural variation (clamped to a safe minimum)
        to prevent machine-exact clockwork delays between downloads.
        """
        if base_delay <= 0:
            return 0.0
        jitter = random.uniform(-0.1 * base_delay, 0.15 * base_delay)
        return max(0.5, round(base_delay + jitter, 2))

    def _make_progress_handler(self, job: DownloadJob, track_index: int):
        """Build an async on_progress callback for a single track.

        The downloader engine calls it with (stage_name, detail) as the track
        moves through downloading → decrypting → remuxing → tagging. Each call
        updates the track's stage + detail, refreshes the idle watchdog timer,
        and broadcasts the job over SSE. ``track_index`` is bound as an argument
        (not captured from a loop variable) so it is always correct.
        """
        async def _on_progress(stage_name: str, detail: str) -> None:
            track = job.tracks[track_index]
            try:
                track.stage = DownloadStage(stage_name)
            except ValueError:
                pass
            track.stage_detail = detail
            job.last_active_time = time.time()
            await self._broadcast_job(job)

        return _on_progress

    async def _process_job(
        self, job_id: str, url: str, config: ServerConfig
    ) -> None:
        """Process a single download job end-to-end."""
        job = self.jobs[job_id]

        # Wait for a download slot (max 2 concurrent downloads globally)
        if _download_semaphore.locked():
            # Add to global waiting list for position tracking
            _waiting_jobs.append((job_id, job))
            job.stage = DownloadStage.QUEUED
            job.queue_position = len(_waiting_jobs)
            await self._broadcast_job(job)

            # Update queue position every 3s while waiting
            async def _update_position():
                while (job_id, job) in _waiting_jobs:
                    await asyncio.sleep(3)
                    if (job_id, job) not in _waiting_jobs:
                        break
                    job.queue_position = _waiting_jobs.index((job_id, job)) + 1
                    await self._broadcast_job(job)

            position_task = asyncio.create_task(_update_position())

        try:
            await _download_semaphore.acquire()
        except asyncio.CancelledError:
            # Cancelled while waiting for a slot — clean up waiting list
            if (job_id, job) in _waiting_jobs:
                _waiting_jobs.remove((job_id, job))
            try:
                position_task.cancel()
            except UnboundLocalError:
                pass
            job.stage = DownloadStage.CANCELLED
            logger.info("Job %s cancelled while waiting for semaphore slot", job_id)
            await self._broadcast_job(job)
            self._cleanup_job(job_id)
            return

        logger.info(
            "Job %s acquired semaphore slot (available: %s)",
            job_id, _download_semaphore._value,
        )
        _active_jobs[job_id] = time.time()  # Track when we acquired the slot

        # Remove from waiting list and cancel position updater
        if (job_id, job) in _waiting_jobs:
            _waiting_jobs.remove((job_id, job))
        try:
            position_task.cancel()
        except UnboundLocalError:
            pass  # Was never queued (semaphore was free)
        try:
            job.error_message = None  # Clear queue message
            job.queue_position = None  # No longer waiting for a slot
            job.last_active_time = time.time()
            # Dynamic timeout: collections with many tracks need ample time.
            # Base 1800s (30m) + up to 180s per track for rate limits and decryption.
            estimated_tracks = len(job.tracks) if job.tracks else 30
            job_timeout = max(1800, estimated_tracks * 180)
            await asyncio.wait_for(
                self._process_job_inner(job_id, url, config),
                timeout=job_timeout,
            )
        except asyncio.TimeoutError:
            job.stage = DownloadStage.ERROR
            job.error_message = (
                f"Download timed out after {int(job_timeout // 60)} minutes. "
                "The server may be experiencing network issues. Please try again."
            )
            logger.error("Job %s timed out after %ds", job_id, job_timeout)
            await self._broadcast_job(job)
            self._cleanup_job(job_id)
        finally:
            _download_semaphore.release()
            _active_jobs.pop(job_id, None)  # Stop tracking this job
            logger.info(
                "Job %s released semaphore slot (available: %s)",
                job_id, _download_semaphore._value,
            )
            # Record finish time for stale eviction
            self._job_finish_times[job_id] = time.time()
            # Only clean up immediately if the final file/archive was actually
            # uploaded to cloud storage; otherwise keep local files for fallback streaming.
            if config.cloud_mode and self._storage and job.cloud_download_url:
                self._cleanup_job(job_id)

    async def _process_job_inner(
        self, job_id: str, url: str, config: ServerConfig
    ) -> None:
        """Inner download logic, called within the semaphore."""
        job = self.jobs[job_id]
        try:
            # 0. Verify network connectivity through WARP proxy
            #    This wakes up a sleeping WireGuard tunnel or fails fast
            if not await self._probe_connectivity():
                job.stage = DownloadStage.ERROR
                job.error_message = (
                    "Cannot reach Apple Music servers. "
                    "The network proxy may be down. Please try again in a few minutes."
                )
                await self._broadcast_job(job)
                return

            # 1. Parse URL
            job.stage = DownloadStage.PARSING
            await self._broadcast_job(job)
            logger.info("Job %s: PARSING — building downloader", job_id)

            downloader = self._build_downloader(config, job_id=job_id)
            url_info = downloader.get_url_info(url)
            logger.info("Job %s: URL parsed — type=%s", job_id, url_info)

            if not url_info:
                job.stage = DownloadStage.ERROR
                job.error_message = f'Could not parse URL: "{url}"'
                await self._broadcast_job(job)
                return

            # 2. Build download queue
            job.stage = DownloadStage.PREPARING
            await self._broadcast_job(job)
            logger.info("Job %s: PREPARING — fetching download queue from API", job_id)

            download_queue = await downloader.get_download_queue(url_info)
            logger.info("Job %s: download queue returned %d items", job_id, len(download_queue) if download_queue else 0)
            if not download_queue:
                job.stage = DownloadStage.ERROR
                job.error_message = f'No downloadable media found for "{url}"'
                await self._broadcast_job(job)
                return

            # Filter out music-video items for album/playlist downloads
            if config.exclude_videos and self._is_collection_url(url):
                download_queue = [
                    item for item in download_queue
                    if not (
                        isinstance(item, DownloadItem)
                        and item.media_metadata
                        and item.media_metadata.get("type") == "music-videos"
                    )
                ]
                if not download_queue:
                    job.stage = DownloadStage.ERROR
                    job.error_message = 'All tracks were music videos and excluded by settings'
                    await self._broadcast_job(job)
                    return

            # Filter to user-selected tracks (0-based indices from the preview)
            if job.selected_tracks is not None:
                valid_indices = [i for i in job.selected_tracks if 0 <= i < len(download_queue)]
                if not valid_indices:
                    job.stage = DownloadStage.ERROR
                    job.error_message = 'No valid tracks selected for download'
                    await self._broadcast_job(job)
                    return
                download_queue = [download_queue[i] for i in sorted(valid_indices)]
                logger.info(
                    "Track selection: downloading %d/%d tracks (indices: %s)",
                    len(download_queue), job.total_tracks or len(download_queue), valid_indices,
                )

            # 3. Populate job & track metadata
            # Cache the download queue for retries
            self._job_download_queues[job_id] = download_queue
            job.total_tracks = len(download_queue)

            from gamdl.downloader.constants import MUSIC_VIDEO_MEDIA_TYPE, SONG_MEDIA_TYPE
            raw_type = getattr(url_info, "type", None) or getattr(url_info, "library_type", None) or ""
            if getattr(url_info, "sub_id", None) or raw_type in SONG_MEDIA_TYPE:
                job.media_type = "song"
            elif raw_type in PLAYLIST_MEDIA_TYPE:
                job.media_type = "playlist"
            elif raw_type in ALBUM_MEDIA_TYPE:
                job.media_type = "album"
            elif raw_type in MUSIC_VIDEO_MEDIA_TYPE:
                job.media_type = "music-video"
            else:
                job.media_type = "song" if len(download_queue) == 1 else "album"

            first_item = download_queue[0]
            first_meta_attrs = (getattr(first_item, "media_metadata", None) or {}).get("attributes", {}) or {}
            if job.media_type == "playlist":
                pl_attrs = (getattr(first_item, "playlist_metadata", None) or {}).get("attributes", {}) or {}
                job.title = pl_attrs.get("name") or first_meta_attrs.get("name", "")
                job.artist = pl_attrs.get("curatorName") or ""
                if config.save_cover and not job.playlist_cover_path:
                    await self._download_playlist_cover(job, pl_attrs, job_id)
            elif job.media_type == "album":
                job.title = first_meta_attrs.get("albumName") or first_meta_attrs.get("name", "")
                job.artist = first_meta_attrs.get("artistName", "")
            else:
                job.title = first_meta_attrs.get("name", "")
                job.artist = first_meta_attrs.get("artistName", "")

            job.tracks = []
            for i, item in enumerate(download_queue):
                attrs = {}
                if isinstance(item, DownloadItem) and item.media_metadata:
                    attrs = item.media_metadata.get("attributes", {})

                # Build cover URL from artwork
                cover_url = ""
                artwork = attrs.get("artwork", {})
                if artwork and artwork.get("url"):
                    cover_url = (
                        artwork["url"]
                        .replace("{w}", "300")
                        .replace("{h}", "300")
                    )

                job.tracks.append(
                    TrackProgress(
                        track_index=i + 1,
                        track_total=len(download_queue),
                        title=attrs.get("name", "Unknown"),
                        artist=attrs.get("artistName", "Unknown"),
                        album=attrs.get("albumName", ""),
                        cover_url=cover_url,
                        disc_number=attrs.get("discNumber", 1),
                        disc_total=attrs.get("discCount", 1),
                        stage=DownloadStage.QUEUED,
                    )
                )
            # Compute disc_total from actual track disc numbers
            # (discCount is album-level and may not be in per-track attrs)
            if job.tracks:
                actual_disc_total = max(t.disc_number for t in job.tracks)
                for t in job.tracks:
                    t.disc_total = actual_disc_total
            await self._broadcast_job(job)

            # 4. Download each track
            job.stage = DownloadStage.DOWNLOADING
            for i, download_item in enumerate(download_queue):
                if job.stage == DownloadStage.CANCELLED:
                    break

                job.last_active_time = time.time()

                # Rate-limit delay before each track (except the first) with micro-jitter
                final_p = Path(download_item.final_path) if getattr(download_item, "final_path", None) else None
                already_cached = bool(final_p and final_p.exists() and final_p.stat().st_size > 1024)
                if not already_cached and i > 0 and config.rate_limit_delay > 0:
                    delay = self._get_jittered_delay(config.rate_limit_delay)
                    if delay > 0:
                        logger.debug("Inter-track delay: %.2fs (base: %.1fs)", delay, config.rate_limit_delay)
                        await asyncio.sleep(delay)

                job.current_track = i + 1
                await self._download_single_track_with_retries(
                    job=job,
                    track_index=i,
                    download_item=download_item,
                    download_queue=download_queue,
                    downloader=downloader,
                    config=config,
                    job_id=job_id,
                    log_prefix="Track",
                )
                await self._broadcast_job(job)
                _trim_memory()

            # 5. Download animated artwork (MP4) for albums/playlists
            if (
                config.save_animated_artwork
                and job.stage != DownloadStage.CANCELLED
                and url_info
            ):
                try:
                    await self._download_animated_artwork(job, url_info, config)
                except Exception as e:
                    logger.warning(f"Animated artwork download failed: {e}")

            # 6. Mark job done
            if job.stage != DownloadStage.CANCELLED:
                all_done = all(
                    t.stage in (DownloadStage.DONE, DownloadStage.ERROR)
                    for t in job.tracks
                )
                if all_done:
                    has_errors = any(
                        t.stage == DownloadStage.ERROR for t in job.tracks
                    )
                    if config.cloud_mode and self._storage and self._current_token:
                        try:
                            await asyncio.to_thread(
                                self._upload_job_archive_to_cloud, job_id, config
                            )
                        except Exception as e:
                            logger.warning(
                                "Cloud upload failed for job %s (falling back to direct VM streaming): %s",
                                job_id,
                                e,
                            )
                    job.stage = DownloadStage.DONE
                    if has_errors:
                        job.error_message = "Completed with errors"
                    else:
                        try:
                            async with self._latest_lock:
                                await asyncio.to_thread(self._save_latest_completed_file, job_id, config, url)
                        except Exception as e:
                            logger.warning(f"Failed to package latest download file for job {job_id}: {e}")
            await self._broadcast_job(job)

            # Schedule cleanup after 15 minutes unless cloud upload already succeeded
            if not (config.cloud_mode and self._storage and job.cloud_download_url):
                asyncio.get_running_loop().call_later(
                    900,  # 15 minutes
                    lambda jid=job_id: self._cleanup_job(jid),
                )

        except asyncio.CancelledError:
            job.stage = DownloadStage.CANCELLED
            logger.info(f"Job {job_id} cancelled")
            await self._broadcast_job(job)
            # For non-collections (single tracks), clean up immediately.
            # For collections (albums/playlists), preserve files in deterministic cache
            # so redownloading or retrying resumes where it left off.
            if not self._is_collection_url(url):
                self._cleanup_job(job_id)
        except Exception as e:
            job.stage = DownloadStage.ERROR
            job.error_message = str(e)
            logger.error(f"Job {job_id} failed: {e}", exc_info=True)
            await self._broadcast_job(job)
            # For non-collections (single tracks), clean up immediately.
            # For collections, preserve files so retries can resume.
            if not self._is_collection_url(url):
                self._cleanup_job(job_id)
        finally:
            _trim_memory()

    def cancel_job(self, job_id: str) -> bool:
        """Cancel a running job."""
        job = self.jobs.get(job_id)
        if not job:
            return False
        if job.stage in (DownloadStage.DONE, DownloadStage.ERROR, DownloadStage.CANCELLED):
            return False
        job.stage = DownloadStage.CANCELLED
        # Cancel the async task for immediate interruption
        task = self._job_tasks.get(job_id)
        if task and not task.done():
            task.cancel()
        return True

    async def _execute_codec_fallback(
        self,
        job: DownloadJob,
        track_index: int,
        download_item: DownloadItem,
        config: ServerConfig,
        job_id: str,
    ) -> DownloadItem | None:
        """Attempt to download a track using the fallback codec if configured.
        Returns the resulting DownloadItem on success, or None on failure."""
        if not config.codec_fallback or config.song_codec in ("aac-legacy", "aac-he-legacy"):
            return None

        track = job.tracks[track_index]
        original_codec = config.song_codec
        logger.warning(
            "Codec fallback: job %s track %d failed with '%s', retrying with '%s'",
            job_id, track_index + 1, original_codec, config.codec_fallback,
        )
        track.error_message = (
            f"Codec '{original_codec}' unavailable, falling back to "
            f"'{config.codec_fallback}'…"
        )
        track.stage = DownloadStage.DOWNLOADING
        await self._broadcast_job(job)

        fallback_cfg = replace(config, song_codec=config.codec_fallback)
        fallback_downloader = self._build_downloader(fallback_cfg, job_id=job_id)

        try:
            # Re-fetch/build the download item specifically for the fallback codec
            fallback_item = await fallback_downloader.get_single_download_item_no_filter(
                download_item.media_metadata,
                download_item.playlist_metadata,
            )
            if fallback_item.error:
                raise fallback_item.error

            try:
                result_item = await fallback_downloader.download(
                    fallback_item,
                    on_progress=self._make_progress_handler(job, track_index),
                )
            except MediaFileExists as e:
                media_p = Path(e.media_path)
                cached_res = await self._verify_cached_track(
                    media_p, fallback_item, fallback_cfg, effective_codec=fallback_cfg.song_codec
                )
                if cached_res.ok:
                    logger.info(
                        "Codec fallback: track %d file already exists: %s — reusing file",
                        track_index + 1, e.media_path,
                    )
                    self._populate_track_artifacts(
                        job=job,
                        track_index=track_index,
                        job_id=job_id,
                        output_path=media_p,
                        download_item=fallback_item,
                        config=fallback_cfg,
                        audio_spec=cached_res.audio_spec,
                        verified=cached_res.tier_run in ("fast", "deep"),
                    )
                    return fallback_item
                result_item = await fallback_downloader.download(
                    fallback_item,
                    on_progress=self._make_progress_handler(job, track_index),
                )

            await self._verify_and_finalize_track(
                job=job,
                track_index=track_index,
                result_item=result_item,
                download_item=fallback_item,
                config=fallback_cfg,
                job_id=job_id,
                effective_codec=fallback_cfg.song_codec,
            )

            logger.info("Codec fallback succeeded for job %s track %d", job_id, track_index + 1)
            return fallback_item

        except Exception as fallback_err:
            logger.error(
                "Codec fallback failed for job %s track %d: %s",
                job_id, track_index + 1, fallback_err,
            )
            track.stage = DownloadStage.ERROR
            track.error_message = (
                f"Fallback '{config.codec_fallback}' also failed: {fallback_err}"
            )
            return None

    async def _download_playlist_cover(
        self, job: DownloadJob, pl_attrs: dict, job_id: str
    ) -> None:
        """Fetch playlist cover image to temp dir so server-side ZIPs include it."""
        artwork = pl_attrs.get("artwork") or {}
        raw_url = artwork.get("url") if isinstance(artwork, dict) else None
        if not raw_url:
            return
        cover_url = raw_url.replace("{w}", "1200").replace("{h}", "1200")
        try:
            import httpx as _httpx

            async with _httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                resp = await client.get(cover_url)
                if resp.status_code != 200 or not resp.content:
                    return
            ext = ".jpg"
            lower_url = cover_url.lower()
            if ".png" in lower_url:
                ext = ".png"
            elif ".webp" in lower_url:
                ext = ".webp"
            out_dir = Path(self._get_output_dir_for_job(job_id, url=job.url))
            cover_file = out_dir / f"Cover{ext}"
            cover_file.write_bytes(resp.content)
            job.playlist_cover_path = str(cover_file)
            logger.info("Playlist cover saved: %s (%d bytes)", cover_file, len(resp.content))
        except Exception as e:
            logger.debug("Failed to download playlist cover for job %s: %s", job_id, e)

    async def _download_animated_artwork(
        self, job: DownloadJob, url_info, config: ServerConfig
    ) -> None:
        """Download animated artwork (MP4) for albums/playlists if available."""
        from gamdl.downloader.constants import (
            ALBUM_MEDIA_TYPE,
            PLAYLIST_MEDIA_TYPE,
        )

        url_type = url_info.type or url_info.library_type
        media_id = url_info.sub_id or url_info.id or url_info.library_id

        # Only for albums and playlists
        if url_type not in ALBUM_MEDIA_TYPE and url_type not in PLAYLIST_MEDIA_TYPE:
            return

        # Skip library albums/playlists (they don't have editorialVideo)
        if url_info.library_id:
            return

        if not self._apple_music_api:
            return

        # Fetch metadata with editorialVideo
        api = self._apple_music_api
        if url_type in ALBUM_MEDIA_TYPE:
            response = await api.get_album(media_id, extend="extendedAssetUrls,editorialVideo")
        else:
            response = await api.get_playlist(media_id, extend="extendedAssetUrls,editorialVideo")

        if not response or not response.get("data"):
            return

        attrs = response["data"][0].get("attributes", {})
        editorial_video = attrs.get("editorialVideo", {})
        if not editorial_video:
            logger.info("No animated artwork available for this %s", url_type)
            return

        # Collect HLS stream URLs for each variant
        variants = {
            "animated_cover_square": ("motionSquareVideo1x1", "motionDetailSquare"),
            "animated_cover_tall": ("motionTallVideo3x4", "motionDetailTall"),
        }

        hls_urls = {}  # name -> m3u8 url
        for name, keys in variants.items():
            for key in keys:
                vid = editorial_video.get(key, {})
                if vid.get("video"):
                    hls_urls[name] = vid["video"]
                    break

        if not hls_urls:
            logger.info("editorialVideo present but no usable HLS streams found")
            return

        # Determine output directory from the first successfully downloaded track
        output_dir = None
        for track in job.tracks:
            if track.file_path:
                output_dir = Path(track.file_path).parent
                break

        if not output_dir:
            # Fallback to temp dir
            output_dir = Path(tempfile.gettempdir())

        output_dir.mkdir(parents=True, exist_ok=True)

        # Download each variant using ffmpeg
        for name, m3u8_url in hls_urls.items():
            out_path = output_dir / f"{name}.mp4"
            logger.info("Downloading animated artwork: %s -> %s", name, out_path)

            try:
                proc = await asyncio.create_subprocess_exec(
                    config.ffmpeg_path,
                    "-y",
                    "-i", m3u8_url,
                    "-c", "copy",
                    "-bsf:a", "aac_adtstoasc",
                    "-movflags", "+faststart",
                    str(out_path),
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                _, stderr = await proc.communicate()

                if proc.returncode != 0:
                    logger.warning(
                        "ffmpeg failed for %s (exit %d): %s",
                        name, proc.returncode, stderr.decode()[:500],
                    )
                    continue

                if out_path.exists() and out_path.stat().st_size > 0:
                    job.animated_artwork_paths.append(str(out_path))
                    logger.info("Animated artwork saved: %s (%d bytes)", out_path, out_path.stat().st_size)
                else:
                    logger.warning("ffmpeg produced empty file for %s", name)

            except FileNotFoundError:
                logger.warning("ffmpeg not found at '%s', skipping animated artwork", config.ffmpeg_path)
                return
            except Exception as e:
                logger.warning("Failed to download animated artwork %s: %s", name, e)

        if job.animated_artwork_paths or job.animated_artwork_urls:
            await self._broadcast_job(job)

    async def retry_track(
        self, job_id: str, track_index: int, config: ServerConfig
    ) -> None:
        """Retry a single errored track in a completed job."""
        job = self.jobs.get(job_id)
        if not job:
            raise ValueError("Job not found")
        if track_index < 0 or track_index >= len(job.tracks):
            raise ValueError("Track index out of range")
        track = job.tracks[track_index]
        if track.stage != DownloadStage.ERROR:
            raise ValueError("Track is not in error state")

        asyncio.create_task(
            self._retry_track_task(job_id, track_index, config)
        )

    async def _retry_track_task(
        self, job_id: str, track_index: int, config: ServerConfig
    ) -> None:
        """Background task that re-downloads a single track."""
        job = self.jobs[job_id]
        track = job.tracks[track_index]

        # Reset track state
        track.stage = DownloadStage.DOWNLOADING
        track.error_message = None
        job.stage = DownloadStage.DOWNLOADING
        job.error_message = None
        await self._broadcast_job(job)

        try:
            downloader = self._build_downloader(config, job_id=job_id)

            # Use cached download queue when available (avoids redundant API call)
            download_queue = self._job_download_queues.get(job_id)

            if download_queue and track_index < len(download_queue):
                logger.info("[Retry] Using cached queue for job %s track %d", job_id, track_index)
            else:
                # Cache miss — rebuild from API (fallback)
                logger.info("[Retry] Cache miss for job %s, rebuilding queue from API", job_id)
                url_info = downloader.get_url_info(job.url)
                if not url_info:
                    track.stage = DownloadStage.ERROR
                    track.error_message = "Could not parse URL for retry"
                    await self._broadcast_job(job)
                    return

                download_queue = await downloader.get_download_queue(url_info)
                if not download_queue:
                    track.stage = DownloadStage.ERROR
                    track.error_message = "Could not rebuild download queue"
                    await self._broadcast_job(job)
                    return

                # Re-apply exclude_videos filter if applicable
                if config.exclude_videos:
                    download_queue = [
                        item for item in download_queue
                        if getattr(item, 'media_metadata', {}).get('type') != 'music-videos'
                    ]

                if track_index >= len(download_queue):
                    track.stage = DownloadStage.ERROR
                    track.error_message = "Track index out of range in rebuilt queue"
                    await self._broadcast_job(job)
                    return

                # Update cache for future retries
                self._job_download_queues[job_id] = download_queue

            download_item = download_queue[track_index]
            cfg = self._job_configs.get(job_id) or config
            await self._download_single_track_with_retries(
                job=job,
                track_index=track_index,
                download_item=download_item,
                download_queue=download_queue,
                downloader=downloader,
                config=cfg,
                job_id=job_id,
                log_prefix="[Retry] Track",
            )

        except Exception as e:
            track.stage = DownloadStage.ERROR
            track.error_message = str(e)
            logger.error(f"Retry failed for job {job_id} track {track_index}: {e}", exc_info=True)

        # Re-evaluate job status
        all_done = all(
            t.stage in (DownloadStage.DONE, DownloadStage.ERROR)
            for t in job.tracks
        )
        if all_done:
            has_errors = any(t.stage == DownloadStage.ERROR for t in job.tracks)
            job.stage = DownloadStage.DONE
            if has_errors:
                job.error_message = "Completed with errors"
            else:
                job.error_message = None
        await self._broadcast_job(job)

    async def retry_all_failed(
        self, job_id: str, config: ServerConfig
    ) -> int:
        """Retry all errored tracks in a job. Returns count of retried tracks."""
        job = self.jobs.get(job_id)
        if not job:
            raise ValueError("Job not found")

        failed_indices = [
            i for i, t in enumerate(job.tracks)
            if t.stage == DownloadStage.ERROR
        ]
        if not failed_indices:
            raise ValueError("No failed tracks to retry")

        asyncio.create_task(
            self._retry_all_failed_task(job_id, failed_indices, config)
        )
        return len(failed_indices)

    async def _retry_all_failed_task(
        self, job_id: str, failed_indices: list[int], config: ServerConfig
    ) -> None:
        """Background task that re-downloads all failed tracks serially."""
        job = self.jobs[job_id]
        job.stage = DownloadStage.DOWNLOADING
        job.error_message = None
        await self._broadcast_job(job)

        try:
            downloader = self._build_downloader(config, job_id=job_id)
            url_info = downloader.get_url_info(job.url)
            if not url_info:
                for i in failed_indices:
                    job.tracks[i].error_message = "Could not parse URL for retry"
                await self._broadcast_job(job)
                return

            download_queue = self._job_download_queues.get(job_id)
            if not download_queue:
                download_queue = await downloader.get_download_queue(url_info)
                if not download_queue:
                    for i in failed_indices:
                        job.tracks[i].error_message = "Could not rebuild download queue"
                    await self._broadcast_job(job)
                    return

                if config.exclude_videos:
                    download_queue = [
                        item for item in download_queue
                        if getattr(item, 'media_metadata', {}).get('type') != 'music-videos'
                    ]
                self._job_download_queues[job_id] = download_queue

            for idx, track_index in enumerate(failed_indices):
                if track_index >= len(download_queue):
                    continue
                track = job.tracks[track_index]

                # Rate-limit delay between retries (except the first) with micro-jitter
                if idx > 0 and config.rate_limit_delay > 0:
                    delay = self._get_jittered_delay(config.rate_limit_delay)
                    if delay > 0:
                        logger.debug("Retry inter-track delay: %.2fs (base: %.1fs)", delay, config.rate_limit_delay)
                        await asyncio.sleep(delay)

                download_item = download_queue[track_index]
                cfg = self._job_configs.get(job_id) or config
                await self._download_single_track_with_retries(
                    job=job,
                    track_index=track_index,
                    download_item=download_item,
                    download_queue=download_queue,
                    downloader=downloader,
                    config=cfg,
                    job_id=job_id,
                    log_prefix="[RetryAll] Track",
                )
                await self._broadcast_job(job)

        except Exception as e:
            logger.error(f"Retry-all failed for job {job_id}: {e}", exc_info=True)

        # Re-evaluate job status
        all_done = all(
            t.stage in (DownloadStage.DONE, DownloadStage.ERROR)
            for t in job.tracks
        )
        if all_done:
            has_errors = any(t.stage == DownloadStage.ERROR for t in job.tracks)
            job.stage = DownloadStage.DONE
            if has_errors:
                job.error_message = "Completed with errors"
            else:
                job.error_message = None
        await self._broadcast_job(job)

    # ── SSE broadcast ─────────────────────────────────────────────────────────

    def register_ws(self, queue: asyncio.Queue) -> None:
        self._ws_clients.add(queue)

    def unregister_ws(self, queue: asyncio.Queue) -> None:
        self._ws_clients.discard(queue)

    async def _broadcast(self, message: dict) -> None:
        for q in self._ws_clients:
            try:
                q.put_nowait(message)
            except asyncio.QueueFull:
                pass

    async def _broadcast_job(self, job: DownloadJob) -> None:
        await self._broadcast({"type": "job_update", "data": job.model_dump()})

def check_semaphore_health() -> None:
    """Watchdog: force-cancel any download job that has been inactive/stalled
    with zero track activity for longer than _MAX_JOB_IDLE_TIME (5 minutes).

    Called every 60 seconds from the periodic cleanup loop in main.py.
    Active downloads completing tracks will never be prematurely cancelled.
    """
    from . import api_routes

    now = time.time()
    stuck_jobs = []

    for job_id, acquire_time in list(_active_jobs.items()):
        # Look up job's last_active_time from user managers
        last_active = acquire_time
        for dm in api_routes._user_managers.values():
            job = dm.jobs.get(job_id)
            if job and job.last_active_time:
                last_active = max(last_active, job.last_active_time)
                break

        idle_seconds = now - last_active
        if idle_seconds > _MAX_JOB_IDLE_TIME:
            stuck_jobs.append((job_id, idle_seconds))

    for job_id, idle_seconds in stuck_jobs:
        logger.error(
            "Watchdog: force-cancelling zombie job %s (idle with zero activity for %ds)",
            job_id, int(idle_seconds),
        )

        # Find the asyncio Task for this job across all user managers
        # and cancel it — the CancelledError will propagate through
        # _process_job_inner's except block, which sets the job to
        # CANCELLED state and releases the semaphore in the finally block
        from . import api_routes
        for dm in api_routes._user_managers.values():
            task = dm._job_tasks.get(job_id)
            if task and not task.done():
                task.cancel()
                logger.info("Watchdog: sent cancel signal to job %s task", job_id)
                break
        else:
            # Task not found — force-release semaphore only if this job was actually tracked as holding a slot
            if _active_jobs.pop(job_id, None) is not None:
                logger.warning(
                    "Watchdog: job %s task not found, force-releasing semaphore slot",
                    job_id,
                )
                _download_semaphore.release()
                
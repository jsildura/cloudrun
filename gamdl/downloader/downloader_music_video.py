import asyncio
import os
import time
from pathlib import Path

from ..interface.enums import MusicVideoCodec, MusicVideoResolution
from ..interface.interface_music_video import AppleMusicMusicVideoInterface
from ..interface.types import DecryptionKeyAv, StreamInfoAv
from ..utils import async_subprocess, emit_progress
from .constants import PLAYLIST_MEDIA_TYPE
from .downloader_base import AppleMusicBaseDownloader
from .enums import RemuxFormatMusicVideo, RemuxMode
from .types import DownloadItem

MV_VIDEO_QUALITY_PRESETS: dict[str, list[str]] = {
    "source": ["-c:v", "copy"],
    "h264-high": ["-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
    "h264-balanced": ["-c:v", "libx264", "-crf", "23", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
    "h264-compact": ["-c:v", "libx264", "-crf", "28", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
    "h265-high": [
        "-c:v", "libx265", "-crf", "22", "-preset", "fast",
        "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-x265-params", "log-level=error",
    ],
    "h265-balanced": [
        "-c:v", "libx265", "-crf", "26", "-preset", "fast",
        "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-x265-params", "log-level=error",
    ],
    "h265-compact": [
        "-c:v", "libx265", "-crf", "30", "-preset", "fast",
        "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-x265-params", "log-level=error",
    ],
}

MV_AUDIO_QUALITY_PRESETS: dict[str, list[str]] = {
    "source": ["-c:a", "copy"],
    "aac-320": ["-c:a", "aac", "-b:a", "320k"],
    "aac-256": ["-c:a", "aac", "-b:a", "256k"],
    "aac-192": ["-c:a", "aac", "-b:a", "192k", "-ac", "2"],
    "aac-128": ["-c:a", "aac", "-b:a", "128k", "-ac", "2"],
}

_TRANSCODE_SEMAPHORES: dict[int, asyncio.Semaphore] = {}


def _get_transcode_semaphore() -> asyncio.Semaphore:
    """Return a loop-scoped semaphore bounding concurrent FFmpeg transcodes."""
    loop_id = id(asyncio.get_running_loop())
    sem = _TRANSCODE_SEMAPHORES.get(loop_id)
    if sem is None:
        try:
            limit = max(1, int(os.environ.get("MV_TRANSCODE_CONCURRENCY", "1")))
        except ValueError:
            limit = 1
        sem = asyncio.Semaphore(limit)
        _TRANSCODE_SEMAPHORES[loop_id] = sem
    return sem


class AppleMusicMusicVideoDownloader(AppleMusicBaseDownloader):
    def __init__(
        self,
        base_downloader: AppleMusicBaseDownloader,
        interface: AppleMusicMusicVideoInterface,
        codec_priority: list[MusicVideoCodec] = [
            MusicVideoCodec.H264,
            MusicVideoCodec.H265,
        ],
        remux_format: RemuxFormatMusicVideo = RemuxFormatMusicVideo.M4V,
        resolution: MusicVideoResolution = MusicVideoResolution.R1080P,
        playlist_mode: bool = False,
        video_quality: str = "source",
        audio_quality: str = "source",
        audio_preference: str = "stereo",
    ):
        self.__dict__.update(base_downloader.__dict__)
        self.interface = interface
        self.codec_priority = codec_priority
        self.remux_format = remux_format
        self.resolution = resolution
        self.playlist_mode = playlist_mode or getattr(base_downloader, "playlist_mode", False)
        self.video_quality = video_quality if video_quality in MV_VIDEO_QUALITY_PRESETS else "source"
        self.audio_quality = audio_quality if audio_quality in MV_AUDIO_QUALITY_PRESETS else "source"
        self.audio_preference = audio_preference if audio_preference in ("stereo", "surround") else "stereo"

    async def remux_mp4box(
        self,
        input_path_video: str,
        input_path_audio: str,
        output_path: str,
    ):
        await async_subprocess(
            self.full_mp4box_path,
            "-quiet",
            "-add",
            input_path_audio,
            "-add",
            input_path_video,
            "-itags",
            "artist=placeholder",
            "-keep-utc",
            "-new",
            output_path,
            silent=self.silent,
        )

    def _needs_transcode(self) -> bool:
        """Return True when MP4 output requires re-encoding video or audio."""
        return self.remux_format == RemuxFormatMusicVideo.MP4 and (
            self.video_quality != "source" or self.audio_quality != "source"
        )

    def build_ffmpeg_remux_args(
        self,
        input_path_video: str,
        input_path_audio: str,
        output_path: str,
        with_progress: bool = False,
    ) -> list[str]:
        """Build the FFmpeg argument list for remuxing or MP4 transcoding."""
        if not self._needs_transcode():
            return [
                self.full_ffmpeg_path,
                "-loglevel",
                "error",
                "-y",
                "-i",
                input_path_video,
                "-i",
                input_path_audio,
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                output_path,
            ]

        video_args = list(MV_VIDEO_QUALITY_PRESETS.get(self.video_quality, ["-c:v", "copy"]))
        audio_args = list(MV_AUDIO_QUALITY_PRESETS.get(self.audio_quality, ["-c:a", "copy"]))

        cmd = [
            self.full_ffmpeg_path,
            "-loglevel",
            "error",
            "-y",
            "-i",
            input_path_video,
            "-i",
            input_path_audio,
            *video_args,
        ]
        if self.video_quality != "source":
            try:
                threads = max(1, int(os.environ.get("MV_TRANSCODE_THREADS", "2")))
            except ValueError:
                threads = 2
            cmd.extend(["-threads", str(threads)])

        cmd.extend(audio_args)
        if with_progress:
            cmd.extend(["-progress", "pipe:1", "-nostats"])
        cmd.extend(["-movflags", "+faststart", output_path])
        return cmd

    async def remux_ffmpeg(
        self,
        input_path_video: str,
        input_path_audio: str,
        output_path: str,
        on_progress=None,
        duration_ms: int | None = None,
    ):
        if not self._needs_transcode():
            args = self.build_ffmpeg_remux_args(
                input_path_video,
                input_path_audio,
                output_path,
                with_progress=False,
            )
            await async_subprocess(*args, silent=self.silent)
            return

        args = self.build_ffmpeg_remux_args(
            input_path_video,
            input_path_audio,
            output_path,
            with_progress=True,
        )
        async with _get_transcode_semaphore():
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

            total_us = duration_ms * 1000 if (duration_ms and duration_ms > 0) else 0
            last_pct = -1
            last_emit = 0.0

            async def _read_progress() -> None:
                nonlocal last_pct, last_emit
                if proc.stdout is None:
                    return
                while True:
                    line_bytes = await proc.stdout.readline()
                    if not line_bytes:
                        break
                    line = line_bytes.decode("utf-8", errors="ignore").strip()
                    if not line.startswith(("out_time_us=", "out_time_ms=")):
                        continue
                    raw_val = line.split("=", 1)[1].strip()
                    if raw_val == "N/A":
                        continue
                    try:
                        out_us = int(raw_val)
                    except ValueError:
                        continue
                    if total_us <= 0:
                        continue
                    pct = min(99, max(0, int((out_us / total_us) * 100)))
                    now = time.monotonic()
                    if pct >= last_pct + 5 or (now - last_emit >= 1.0 and pct != last_pct):
                        last_pct = pct
                        last_emit = now
                        await emit_progress(
                            on_progress,
                            "remuxing",
                            f"Converting to MP4 {pct}%…",
                        )

            _, stderr_bytes = await asyncio.gather(
                _read_progress(),
                proc.stderr.read() if proc.stderr else asyncio.sleep(0, result=b""),
            )
            returncode = await proc.wait()
            if returncode != 0:
                err_msg = (stderr_bytes or b"").decode("utf-8", errors="ignore").strip()
                raise RuntimeError(
                    f"ffmpeg exited with status {returncode}: {err_msg or 'unknown error'}"
                )

    async def get_decryption_key(
        self,
        stream_info: StreamInfoAv,
    ) -> DecryptionKeyAv:
        return await self.interface.get_decryption_key(
            stream_info,
            self.cdm,
        )

    async def decrypt_mp4decrypt(
        self,
        input_path: str,
        output_path: str,
        decryption_key: str,
    ):
        await async_subprocess(
            self.full_mp4decrypt_path,
            "--key",
            f"1:{decryption_key}",
            input_path,
            output_path,
            silent=self.silent,
        )

    async def stage(
        self,
        encrypted_path_video: str,
        encrypted_path_audio: str,
        decrypted_path_video: str,
        decrypted_path_audio: str,
        staged_path: str,
        decryption_key: DecryptionKeyAv,
        on_progress=None,
        duration_ms: int | None = None,
    ):
        await self.decrypt_mp4decrypt(
            encrypted_path_video,
            decrypted_path_video,
            decryption_key.video_track.key,
        )
        await self.decrypt_mp4decrypt(
            encrypted_path_audio,
            decrypted_path_audio,
            decryption_key.audio_track.key,
        )

        if self._needs_transcode():
            await emit_progress(on_progress, "remuxing", "Converting to MP4…")
            await self.remux_ffmpeg(
                decrypted_path_video,
                decrypted_path_audio,
                staged_path,
                on_progress=on_progress,
                duration_ms=duration_ms,
            )
            return

        await emit_progress(on_progress, "remuxing", "Remuxing container…")
        if self.remux_mode == RemuxMode.MP4BOX:
            await self.remux_mp4box(
                decrypted_path_video,
                decrypted_path_audio,
                staged_path,
            )
        else:
            await self.remux_ffmpeg(
                decrypted_path_video,
                decrypted_path_audio,
                staged_path,
            )

    def get_cover_path(
        self,
        final_path: str,
        file_extension: str,
    ) -> str:
        return str(Path(final_path).with_suffix(file_extension))

    async def get_download_item(
        self,
        music_video_metadata: dict,
        playlist_metadata: dict = None,
    ) -> DownloadItem:
        download_item = DownloadItem()

        download_item.media_metadata = music_video_metadata
        download_item.playlist_metadata = playlist_metadata

        music_video_id = self.interface.get_media_id_of_library_media(
            music_video_metadata,
        )

        itunes_page_metadata = await self.interface.get_itunes_page_metadata(
            music_video_metadata,
        )
        download_item.media_tags = await self.interface.get_tags(
            music_video_metadata,
            itunes_page_metadata,
        )

        is_catalog_playlist = (
            playlist_metadata is not None
            and playlist_metadata.get("type") in PLAYLIST_MEDIA_TYPE
            and not playlist_metadata.get("type", "").startswith("library")
            and str(playlist_metadata.get("id", "")).startswith("pl.")
        )

        if playlist_metadata:
            download_item.playlist_tags = self.get_playlist_tags(
                playlist_metadata,
                music_video_metadata,
            )
            download_item.playlist_file_path = self.get_playlist_file_path(
                download_item.playlist_tags,
            )

        if self.playlist_mode and is_catalog_playlist:
            playlist_attrs = playlist_metadata.get("attributes", {})
            playlist_name = playlist_attrs.get("name")
            if playlist_name:
                download_item.media_tags.album = playlist_name

            playlist_artist = playlist_attrs.get("artistName") or playlist_attrs.get("curatorName")
            if playlist_artist:
                download_item.media_tags.album_artist = playlist_artist

            download_item.media_tags.disc = 1
            download_item.media_tags.disc_total = 1

            if download_item.playlist_tags and download_item.playlist_tags.playlist_track:
                download_item.media_tags.track = download_item.playlist_tags.playlist_track

            tracks_list = playlist_metadata.get("relationships", {}).get("tracks", {}).get("data", [])
            total_tracks = playlist_attrs.get("trackCount") or len(tracks_list) or download_item.media_tags.track_total
            if total_tracks:
                download_item.media_tags.track_total = int(total_tracks)

        download_item.stream_info = await self.interface.get_stream_info(
            music_video_metadata,
            itunes_page_metadata,
            self.codec_priority,
            self.resolution,
            audio_preference=self.audio_preference,
        )
        if download_item.stream_info is None:
            raise ValueError(
                "No compatible video or audio stream found for this music video."
            )

        download_item.decryption_key = await self.get_decryption_key(
            download_item.stream_info,
        )

        download_item.random_uuid = self.get_random_uuid()
        download_item.staged_path = self.get_temp_path(
            music_video_id,
            download_item.random_uuid,
            "staged",
            (
                "."
                + (
                    "mp4"
                    if self.remux_format == RemuxFormatMusicVideo.MP4
                    else download_item.stream_info.file_format.value
                )
            ),
        )
        download_item.final_path = self.get_final_path(
            download_item.media_tags,
            Path(download_item.staged_path).suffix,
            download_item.playlist_tags,
        )

        cover_source_metadata = (
            playlist_metadata
            if (self.playlist_mode and is_catalog_playlist and playlist_metadata.get("attributes", {}).get("artwork"))
            else music_video_metadata
        )

        download_item.cover_url_template = self.interface.get_cover_url_template(
            cover_source_metadata,
            self.cover_format,
        )
        download_item.cover_url = self.interface.get_cover_url(
            download_item.cover_url_template,
            self.cover_size,
            self.cover_format,
        )

        cover_file_extension = await self.interface.get_cover_file_extension(
            download_item.cover_url,
            self.cover_format,
        )
        if cover_file_extension:
            download_item.cover_path = self.get_cover_path(
                download_item.final_path,
                cover_file_extension,
            )

        return download_item

    async def download(
        self,
        download_item: DownloadItem,
        on_progress=None,
    ) -> None:
        encrypted_path_video = self.get_temp_path(
            download_item.media_metadata["id"],
            download_item.random_uuid,
            "encrypted_video",
            ".mp4",
        )
        encrypted_path_audio = self.get_temp_path(
            download_item.media_metadata["id"],
            download_item.random_uuid,
            "encrypted_audio",
            ".m4a",
        )

        await emit_progress(on_progress, "downloading", "Downloading video stream…")
        await self.download_stream(
            download_item.stream_info.video_track.stream_url,
            encrypted_path_video,
        )
        await self.download_stream(
            download_item.stream_info.audio_track.stream_url,
            encrypted_path_audio,
        )

        decrypted_path_video = self.get_temp_path(
            download_item.media_metadata["id"],
            download_item.random_uuid,
            "decrypted_video",
            ".mp4",
        )
        decrypted_path_audio = self.get_temp_path(
            download_item.media_metadata["id"],
            download_item.random_uuid,
            "decrypted_audio",
            ".m4a",
        )

        raw_duration = (
            (download_item.media_metadata.get("attributes") or {}).get("durationInMillis")
            if isinstance(download_item.media_metadata, dict)
            else None
        )
        try:
            duration_ms = int(raw_duration) if raw_duration else None
        except (TypeError, ValueError):
            duration_ms = None

        await emit_progress(on_progress, "decrypting", "Decrypting video & audio…")
        await self.stage(
            encrypted_path_video,
            encrypted_path_audio,
            decrypted_path_video,
            decrypted_path_audio,
            download_item.staged_path,
            download_item.decryption_key,
            on_progress=on_progress,
            duration_ms=duration_ms,
        )

        cover_bytes = await self.interface.get_cover_bytes(download_item.cover_url)
        await emit_progress(on_progress, "tagging", "Embedding metadata & artwork…")
        await self.apply_tags(
            download_item.staged_path,
            download_item.media_tags,
            cover_bytes,
        )

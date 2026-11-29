"""Audio and media stream integrity verification using ffprobe and ffmpeg."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
from dataclasses import dataclass
from pathlib import Path

from gamdl.interface.enums import SongCodec

logger = logging.getLogger(__name__)

VALID_VERIFY_MODES = ("off", "fast", "wrapper", "always")

_EXPECTED_CODEC_MAP: dict[str, set[str]] = {
    "alac": {"alac"},
    "atmos": {"eac3"},
    "ac3": {"ac3"},
    "aac": {"aac"},
    "aac-legacy": {"aac"},
    "aac-he": {"aac"},
    "aac-he-legacy": {"aac"},
    "aac-binaural": {"aac"},
    "aac-downmix": {"aac"},
    "aac-he-binaural": {"aac"},
    "aac-he-downmix": {"aac"},
}

_VIDEO_EXTENSIONS = {".m4v", ".mp4", ".mov", ".mkv"}
_MAX_VOLUME_RE = re.compile(r"max_volume:\s*(-inf|[-+]?\d+(?:\.\d+)?)\s*dB", re.IGNORECASE)


class IntegrityVerificationError(Exception):
    """Raised when a downloaded track fails container or stream integrity checks."""


@dataclass(slots=True)
class VerificationResult:
    ok: bool
    audio_spec: str | None = None
    duration_sec: float | None = None
    error_reason: str | None = None
    tier_run: str = "fast"  # "off" | "fast" | "deep" | "skipped"
    warning: str | None = None


def is_wrapper_codec(song_codec: str | None, use_wrapper: bool) -> bool:
    """Return True when the given song_codec goes through Wrapper decryption."""
    if not use_wrapper or not song_codec:
        return False
    try:
        return not SongCodec(song_codec).is_legacy()
    except ValueError:
        return song_codec not in ("aac-legacy", "aac-he-legacy")


def _resolve_ffmpeg(ffmpeg_path: str | None = None) -> str | None:
    """Resolve the ffmpeg executable path."""
    candidate = ffmpeg_path or "ffmpeg"
    if Path(candidate).is_file():
        return str(Path(candidate))
    return shutil.which(candidate)


def _resolve_ffprobe(ffmpeg_path: str | None = None) -> str | None:
    """Resolve ffprobe from PATH or alongside the configured ffmpeg binary."""
    direct = shutil.which("ffprobe")
    if direct:
        return direct

    ffmpeg_bin = _resolve_ffmpeg(ffmpeg_path)
    if ffmpeg_bin:
        ff_p = Path(ffmpeg_bin)
        sibling = ff_p.with_name(f"ffprobe{ff_p.suffix}")
        if sibling.is_file():
            return str(sibling)
    return None


def _fmt_duration(seconds: float) -> str:
    """Format duration seconds cleanly as M:SS."""
    total = max(0, int(round(seconds)))
    mins, secs = divmod(total, 60)
    return f"{mins}:{secs:02d}"


def _format_audio_spec(stream: dict, effective_codec: str | None = None) -> str:
    """Build a compact human-readable stream summary like 'ALAC 24-bit/96kHz'."""
    codec_name = (stream.get("codec_name") or "").lower()

    if codec_name == "alac":
        label = "ALAC"
    elif codec_name == "eac3":
        label = "Dolby Atmos" if effective_codec == "atmos" else "E-AC-3"
    elif codec_name == "ac3":
        label = "AC-3"
    elif codec_name == "aac":
        label = "AAC"
    else:
        label = codec_name.upper() if codec_name else "Audio"

    details: list[str] = []
    bits = stream.get("bits_per_raw_sample") or stream.get("bits_per_sample")
    try:
        bits_int = int(bits) if bits is not None else 0
    except (TypeError, ValueError):
        bits_int = 0
    if codec_name == "alac" and bits_int > 0:
        details.append(f"{bits_int}-bit")

    sample_rate = stream.get("sample_rate")
    try:
        sr_hz = int(sample_rate) if sample_rate is not None else 0
    except (TypeError, ValueError):
        sr_hz = 0
    if sr_hz > 0:
        khz = sr_hz / 1000.0
        sr_str = f"{khz:.1f}".rstrip("0").rstrip(".") + "kHz"
        details.append(sr_str)

    bit_rate = stream.get("bit_rate")
    try:
        kbps = int(round(int(bit_rate) / 1000.0)) if bit_rate is not None else 0
    except (TypeError, ValueError):
        kbps = 0
    if codec_name != "alac" and kbps > 0:
        details.append(f"{kbps}kbps")

    channels = stream.get("channels")
    try:
        ch_int = int(channels) if channels is not None else 0
    except (TypeError, ValueError):
        ch_int = 0
    if codec_name in ("eac3", "ac3") and ch_int > 2:
        details.append(f"{ch_int}ch")

    if codec_name == "alac" and len(details) >= 2:
        return f"{label} {'/'.join(details[:2])}"
    if details:
        return f"{label} {' '.join(details)}"
    return label


async def _run_subprocess(
    cmd: list[str],
    timeout_sec: float,
) -> tuple[int, bytes, bytes]:
    """Execute a subprocess with hard timeout and kill-on-cancel safety."""
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        return proc.returncode or 0, stdout, stderr
    except (asyncio.TimeoutError, asyncio.CancelledError):
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await proc.wait()
        except Exception:
            pass
        raise


def _parse_duration_sec(stream: dict | None, fmt: dict | None) -> float | None:
    """Extract duration in seconds from stream or format metadata."""
    for source in (stream or {}, fmt or {}):
        raw = source.get("duration")
        if raw is None or raw == "N/A":
            continue
        try:
            val = float(raw)
            if val > 0:
                return val
        except (TypeError, ValueError):
            continue
    return None


def _summarize_ffmpeg_error(stderr_text: str) -> str:
    """Pick the first informative error line from ffmpeg/ffprobe stderr."""
    lines = [line.strip() for line in stderr_text.splitlines() if line.strip()]
    if not lines:
        return "decoder error"
    snippet = lines[0]
    if len(snippet) > 140:
        snippet = snippet[:137] + "..."
    return snippet


async def _probe_media(
    file_path: Path,
    ffprobe_bin: str,
    expected_duration_ms: int | None,
    effective_codec: str | None,
    is_video: bool,
) -> VerificationResult:
    """Tier 1: Verify container structure, stream codec, and duration parity."""
    cmd = [
        ffprobe_bin,
        "-v", "error",
        "-show_entries",
        "format=format_name,duration,size:stream=index,codec_type,codec_name,sample_rate,channels,channel_layout,bits_per_raw_sample,bits_per_sample,bit_rate,duration",
        "-of", "json",
        str(file_path),
    ]
    try:
        rc, stdout, stderr = await _run_subprocess(cmd, timeout_sec=15.0)
    except asyncio.TimeoutError:
        return VerificationResult(ok=False, error_reason="ffprobe timed out inspecting container", tier_run="fast")

    stderr_text = stderr.decode("utf-8", errors="replace").strip()
    if rc != 0:
        return VerificationResult(
            ok=False,
            error_reason=f"Invalid media container ({_summarize_ffmpeg_error(stderr_text)})",
            tier_run="fast",
        )

    try:
        payload = json.loads(stdout.decode("utf-8", errors="replace") or "{}")
    except json.JSONDecodeError:
        return VerificationResult(ok=False, error_reason="Corrupt container metadata (unparseable ffprobe JSON)", tier_run="fast")

    streams = payload.get("streams") or []
    fmt = payload.get("format") or {}

    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    video_streams = [s for s in streams if s.get("codec_type") == "video"]

    if is_video:
        if not video_streams:
            return VerificationResult(ok=False, error_reason="Missing video stream in media container", tier_run="fast")
        primary_stream = video_streams[0]
        duration_sec = _parse_duration_sec(primary_stream, fmt)
        spec = (audio_streams[0].get("codec_name") or "").upper() if audio_streams else "Video"
    else:
        if not audio_streams:
            return VerificationResult(ok=False, error_reason="No audio stream found in container", tier_run="fast")
        primary_stream = audio_streams[0]
        actual_codec = (primary_stream.get("codec_name") or "").lower()
        expected_codecs = _EXPECTED_CODEC_MAP.get(effective_codec or "")
        if expected_codecs and actual_codec not in expected_codecs:
            return VerificationResult(
                ok=False,
                error_reason=f"Codec mismatch (got '{actual_codec or 'unknown'}', expected {'/'.join(sorted(expected_codecs))})",
                tier_run="fast",
            )
        duration_sec = _parse_duration_sec(primary_stream, fmt)
        spec = _format_audio_spec(primary_stream, effective_codec=effective_codec)

    if duration_sec is None or duration_sec <= 0.1:
        return VerificationResult(
            ok=False,
            audio_spec=spec,
            duration_sec=duration_sec,
            error_reason="Media stream has zero or invalid duration",
            tier_run="fast",
        )

    if expected_duration_ms and expected_duration_ms > 0:
        expected_sec = expected_duration_ms / 1000.0
        tolerance = max(3.0, expected_sec * 0.03)
        if abs(duration_sec - expected_sec) > tolerance:
            return VerificationResult(
                ok=False,
                audio_spec=spec,
                duration_sec=duration_sec,
                error_reason=f"Duration mismatch (got {_fmt_duration(duration_sec)}, expected {_fmt_duration(expected_sec)})",
                tier_run="fast",
            )

    return VerificationResult(
        ok=True,
        audio_spec=spec,
        duration_sec=duration_sec,
        tier_run="fast",
    )


async def _deep_decode_audio(
    file_path: Path,
    ffmpeg_bin: str,
) -> str | None:
    """Tier 2: Decode every audio frame single-threaded to detect bitstream corruption.
    Returns None on clean decode, or an error string on failure.
    """
    cmd = [
        ffmpeg_bin,
        "-nostdin",
        "-hide_banner",
        "-loglevel", "error",
        "-threads", "1",
        "-i", str(file_path),
        "-vn",
        "-f", "null", "-",
    ]
    try:
        rc, _, stderr = await _run_subprocess(cmd, timeout_sec=90.0)
    except asyncio.TimeoutError:
        return "Audio stream decode timed out"

    stderr_text = stderr.decode("utf-8", errors="replace").strip()
    if rc != 0 or stderr_text:
        return f"Corrupt audio frames ({_summarize_ffmpeg_error(stderr_text)})"
    return None


async def _check_digital_silence(
    file_path: Path,
    ffmpeg_bin: str,
) -> str | None:
    """Opt-in silence check for suspected zeroed Wrapper decryption (>5s tracks)."""
    cmd = [
        ffmpeg_bin,
        "-nostdin",
        "-hide_banner",
        "-nostats",
        "-v", "info",
        "-threads", "1",
        "-i", str(file_path),
        "-vn",
        "-af", "volumedetect",
        "-f", "null", "-",
    ]
    try:
        rc, _, stderr = await _run_subprocess(cmd, timeout_sec=90.0)
    except asyncio.TimeoutError:
        return "Silence check timed out"

    if rc != 0:
        return "Audio silence check failed to decode stream"

    stderr_text = stderr.decode("utf-8", errors="replace")
    match = _MAX_VOLUME_RE.search(stderr_text)
    if not match:
        return None
    raw_val = match.group(1).lower()
    if raw_val == "-inf":
        return "Silent audio stream detected (all-zero frames)"
    try:
        if float(raw_val) < -90.0:
            return f"Silent audio stream detected (max volume {raw_val} dB)"
    except ValueError:
        pass
    return None


async def verify_media_file(
    file_path: str | Path,
    *,
    mode: str = "wrapper",
    effective_codec: str | None = None,
    use_wrapper: bool = False,
    expected_duration_ms: int | None = None,
    is_video: bool | None = None,
    ffmpeg_path: str | None = None,
    check_silence: bool = False,
    force_fast_only: bool = False,
) -> VerificationResult:
    """Verify container, metadata, and audio stream integrity for a downloaded file."""
    norm_mode = (mode or "wrapper").lower()
    if norm_mode not in VALID_VERIFY_MODES:
        norm_mode = "wrapper"
    if norm_mode == "off":
        return VerificationResult(ok=True, tier_run="off")

    path = Path(file_path)
    if not path.exists():
        return VerificationResult(ok=False, error_reason="Downloaded file missing on disk", tier_run="fast")
    if path.stat().st_size <= 1024:
        return VerificationResult(ok=False, error_reason=f"File too small ({path.stat().st_size} bytes)", tier_run="fast")

    if is_video is None:
        is_video = path.suffix.lower() in _VIDEO_EXTENSIONS and effective_codec is None

    ffprobe_bin = _resolve_ffprobe(ffmpeg_path)
    if not ffprobe_bin:
        logger.debug("ffprobe not found; skipping stream integrity check for %s", path.name)
        return VerificationResult(ok=True, tier_run="skipped", warning="ffprobe not available")

    probe_res = await _probe_media(
        file_path=path,
        ffprobe_bin=ffprobe_bin,
        expected_duration_ms=expected_duration_ms,
        effective_codec=effective_codec,
        is_video=is_video,
    )
    if not probe_res.ok:
        return probe_res

    if force_fast_only or is_video or norm_mode == "fast":
        return probe_res

    run_deep = norm_mode == "always" or (
        norm_mode == "wrapper" and is_wrapper_codec(effective_codec, use_wrapper)
    )
    if not run_deep:
        return probe_res

    ffmpeg_bin = _resolve_ffmpeg(ffmpeg_path)
    if not ffmpeg_bin:
        logger.debug("ffmpeg not found; returning fast probe result for %s", path.name)
        return VerificationResult(
            ok=True,
            audio_spec=probe_res.audio_spec,
            duration_sec=probe_res.duration_sec,
            tier_run="fast",
            warning="ffmpeg not available for deep decode",
        )

    decode_err = await _deep_decode_audio(path, ffmpeg_bin)
    if decode_err:
        return VerificationResult(
            ok=False,
            audio_spec=probe_res.audio_spec,
            duration_sec=probe_res.duration_sec,
            error_reason=decode_err,
            tier_run="deep",
        )

    if check_silence and (probe_res.duration_sec or 0) > 5.0:
        silence_err = await _check_digital_silence(path, ffmpeg_bin)
        if silence_err:
            return VerificationResult(
                ok=False,
                audio_spec=probe_res.audio_spec,
                duration_sec=probe_res.duration_sec,
                error_reason=silence_err,
                tier_run="deep",
            )

    return VerificationResult(
        ok=True,
        audio_spec=probe_res.audio_spec,
        duration_sec=probe_res.duration_sec,
        tier_run="deep",
    )

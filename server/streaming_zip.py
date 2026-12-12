"""Server-side streaming ZIP archive builder (ZIP_STORED, ZIP64-capable, O(1) RAM)."""

from __future__ import annotations

import re
import zipfile
from pathlib import Path
from urllib.parse import quote

from zipstream import ZipStream

from .config import ServerConfig
from .models import DownloadJob, DownloadStage

_ILLEGAL_FILENAME_RE = re.compile(r'[<>:"/\\|?*]')


def _folder_of(rel_path: str | None) -> str:
    if not rel_path:
        return ""
    norm = rel_path.replace("\\", "/")
    idx = norm.rfind("/")
    return norm[: idx + 1] if idx >= 0 else ""


def _unique_arcname(candidate: str, used_paths: set[str]) -> str:
    unique = candidate
    counter = 1
    while unique in used_paths:
        dot_idx = candidate.rfind(".")
        if dot_idx > 0:
            unique = f"{candidate[:dot_idx]} ({counter}){candidate[dot_idx:]}"
        else:
            unique = f"{candidate} ({counter})"
        counter += 1
    used_paths.add(unique)
    return unique


def render_archive_filename(job: DownloadJob, config: ServerConfig) -> str:
    """Render the download ZIP filename matching the user's compressed_*_template."""
    first = job.tracks[0] if job.tracks else None
    media_type = job.media_type or ("song" if len(job.tracks) == 1 else "album")

    if media_type == "song":
        tpl = config.compressed_single_template or "{title} - {album_artist}"
    elif media_type == "playlist":
        tpl = config.compressed_playlist_template or "{playlist} - {album_artist}"
    else:
        tpl = config.compressed_album_template or "{album} - {album_artist}"

    job_title = (job.title or "").strip()
    job_artist = (job.artist or "").strip()
    if job_artist.lower() == "unknown":
        job_artist = ""

    album_name = (first.album if first and first.album else "") or job_title
    track_title = (first.title if first and first.title else "") or job_title
    track_artist = (first.artist if first and first.artist else "") or job_artist
    if track_artist.lower() == "unknown":
        track_artist = ""

    replacements = {
        "{title}": track_title or job_title,
        "{artist}": track_artist or job_artist,
        "{album}": album_name or track_title,
        "{album_artist}": job_artist or track_artist,
        "{playlist}": job_title or album_name,
        "{playlist_artist}": job_artist or track_artist,
    }

    name = tpl
    for token, val in replacements.items():
        name = name.replace(token, val)

    # Clean dangling separators when artist is empty (e.g. " - ")
    name = re.sub(r"\s*-\s*$", "", name)
    name = re.sub(r"^\s*-\s*", "", name).strip()
    if not name:
        name = job_title or album_name or job.job_id

    name = _ILLEGAL_FILENAME_RE.sub("_", name).strip()
    if not name:
        name = job.job_id
    return f"{name}.zip"


def inspect_job_archive(
    job: DownloadJob,
    job_temp_dir: str | None,
    config: ServerConfig,
) -> tuple[list[tuple[str, str]], str, bool]:
    """Collect (arcname, disk_path) entries, target filename, and whether output is a ZIP."""
    entries: list[tuple[str, str]] = []
    used_paths: set[str] = set()

    disc_numbers = [(t.disc_number or 1) for t in job.tracks] or [1]
    max_disc = max(1, *disc_numbers)
    use_disc_folders = max_disc > 1 and bool(config.disc_folder_enabled)
    disc_label = (config.disc_folder_label or "Disc").strip() or "Disc"

    seen_cover_targets: set[tuple[str, str]] = set()
    cover_files_by_disc: dict[int, list[str]] = {}
    root_cover_files: list[str] = []

    done_tracks = [t for t in job.tracks if t.stage == DownloadStage.DONE]
    for t in done_tracks:
        rel_folder = _folder_of(t.relative_path)
        disc_num = t.disc_number or 1
        target_folder = f"{rel_folder}{disc_label} {disc_num}/" if use_disc_folders else rel_folder

        if t.file_path and Path(t.file_path).is_file():
            audio_p = Path(t.file_path)
            arcname = _unique_arcname(f"{target_folder}{audio_p.name}", used_paths)
            entries.append((arcname, str(audio_p)))

        if t.synced_lyrics_file_path and Path(t.synced_lyrics_file_path).is_file():
            lrc_p = Path(t.synced_lyrics_file_path)
            arcname = _unique_arcname(f"{target_folder}{lrc_p.name}", used_paths)
            entries.append((arcname, str(lrc_p)))

        if t.cover_file_path and Path(t.cover_file_path).is_file():
            cov_p = Path(t.cover_file_path)
            resolved_key = str(cov_p.resolve())
            if use_disc_folders:
                if (str(disc_num), resolved_key) not in seen_cover_targets:
                    seen_cover_targets.add((str(disc_num), resolved_key))
                    cover_files_by_disc.setdefault(disc_num, []).append(str(cov_p))
            else:
                if ("root", resolved_key) not in seen_cover_targets:
                    seen_cover_targets.add(("root", resolved_key))
                    root_cover_files.append(str(cov_p))

    base_cover_folder = _folder_of(done_tracks[0].relative_path) if done_tracks else ""
    if use_disc_folders:
        for disc_num, paths in sorted(cover_files_by_disc.items()):
            for cov_str in paths:
                cov_p = Path(cov_str)
                arcname = _unique_arcname(f"{base_cover_folder}{disc_label} {disc_num}/{cov_p.name}", used_paths)
                entries.append((arcname, cov_str))
    else:
        for cov_str in root_cover_files:
            cov_p = Path(cov_str)
            arcname = _unique_arcname(f"{base_cover_folder}{cov_p.name}", used_paths)
            entries.append((arcname, cov_str))

    playlist_cover = getattr(job, "playlist_cover_path", None)
    if playlist_cover and Path(playlist_cover).is_file():
        pl_cov_p = Path(playlist_cover)
        arcname = _unique_arcname(pl_cov_p.name, used_paths)
        entries.append((arcname, str(pl_cov_p)))

    for art_raw in job.animated_artwork_paths or []:
        if art_raw and Path(art_raw).is_file():
            art_p = Path(art_raw)
            arcname = _unique_arcname(art_p.name, used_paths)
            entries.append((arcname, str(art_p)))

    if len(entries) == 1:
        single_path = Path(entries[0][1])
        return entries, single_path.name, False

    return entries, render_archive_filename(job, config), True


def build_zip_stream(entries: list[tuple[str, str]]) -> tuple[ZipStream, int]:
    """Build a sized, uncompressed (ZIP_STORED) ZipStream from (arcname, disk_path) pairs."""
    zs = ZipStream(compress_type=zipfile.ZIP_STORED, sized=True)
    for arcname, disk_path in entries:
        zs.add_path(disk_path, arcname=arcname)
    return zs, len(zs)


def build_content_disposition(filename: str) -> str:
    """Return an RFC 5987 Content-Disposition header safe for non-ASCII filenames."""
    ascii_fallback = (
        filename.encode("ascii", "ignore").decode("ascii").replace('"', "'").strip()
    )
    if not ascii_fallback or ascii_fallback.startswith("."):
        ext = Path(filename).suffix or ".zip"
        ascii_fallback = f"download{ext}"
    encoded = quote(filename, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded}'

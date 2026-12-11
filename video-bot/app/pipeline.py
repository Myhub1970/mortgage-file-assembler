"""Video editing pipeline: trim silences -> reframe to 9:16 -> transcribe -> burn captions."""
import json
import logging
import re
import subprocess
from pathlib import Path

import httpx

from . import captions, config, db

log = logging.getLogger("pipeline")
W, H, FPS = 1080, 1920, 30


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed: {p.stderr[-1500:]}")
    return p


def probe(path: Path) -> dict:
    p = run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(path)])
    info = json.loads(p.stdout)
    v = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    if not v:
        raise RuntimeError("file has no video stream")
    return {
        "duration": float(info["format"].get("duration", 0)),
        "has_audio": any(s["codec_type"] == "audio" for s in info["streams"]),
    }


def speech_segments(path: Path, duration: float, noise_db: float, min_silence: float, pad=0.12):
    """Return [(start, end)] spans to keep, i.e. everything except long silences."""
    p = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn",
                        "-af", f"silencedetect=noise={noise_db}dB:d={min_silence}", "-f", "null", "-"],
                       capture_output=True, text=True)
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", p.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", p.stderr)]
    if len(ends) < len(starts):
        ends.append(duration)
    keep, cursor = [], 0.0
    for s, e in zip(starts, ends):
        a, b = cursor, max(0.0, s) + pad
        if b - a > 0.1:
            keep.append((round(a, 3), round(b, 3)))
        cursor = max(cursor, e - pad)
    if duration - cursor > 0.1:
        keep.append((round(cursor, 3), round(duration, 3)))
    return keep or [(0.0, duration)]


def edit(src: Path, out: Path, keep, has_audio: bool, reframe: str, trimmed: bool):
    sel = "+".join(f"between(t,{a},{b})" for a, b in keep)
    v = f"[0:v]fps={FPS}"
    if trimmed:
        v += f",select='{sel}',setpts=N/{FPS}/TB"
    if reframe == "crop":
        v += f",scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1[v]"
    else:
        v += (f",split=2[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},"
              f"boxblur=24:2[bg];[b]scale={W}:{H}:force_original_aspect_ratio=decrease[fg];"
              f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]")
    graph = v
    maps = ["-map", "[v]"]
    if has_audio:
        graph += ";[0:a]" + (f"aselect='{sel}',asetpts=N/SR/TB" if trimmed else "anull") + "[a]"
        maps += ["-map", "[a]", "-c:a", "aac", "-b:a", "160k"]
    run(["ffmpeg", "-y", "-hide_banner", "-i", str(src), "-filter_complex", graph, *maps,
         "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
         "-movflags", "+faststart", str(out)])


def transcribe(video: Path, workdir: Path) -> list[dict]:
    if not config.OPENAI_API_KEY:
        raise RuntimeError("OPENAI_API_KEY is not set, so captions can't be transcribed")
    audio = workdir / "audio.mp3"
    run(["ffmpeg", "-y", "-hide_banner", "-i", str(video), "-vn", "-ac", "1", "-ar", "16000",
         "-b:a", "48k", str(audio)])
    with open(audio, "rb") as f:
        r = httpx.post("https://api.openai.com/v1/audio/transcriptions",
                       headers={"Authorization": f"Bearer {config.OPENAI_API_KEY}"},
                       data={"model": "whisper-1", "response_format": "verbose_json",
                             "timestamp_granularities[]": "word"},
                       files={"file": ("audio.mp3", f, "audio/mpeg")}, timeout=600)
    r.raise_for_status()
    return [{"word": w["word"], "start": float(w["start"]), "end": float(w["end"])}
            for w in r.json().get("words", [])]


def _ffpath(p: Path) -> str:
    return str(p).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")


def burn(edited: Path, words: list[dict], workdir: Path, out: Path):
    ass = workdir / "captions.ass"
    ass.write_text(captions.build_ass(words), encoding="utf-8")
    run(["ffmpeg", "-y", "-hide_banner", "-i", str(edited), "-vf", f"ass='{_ffpath(ass)}'",
         "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
         "-c:a", "copy", "-movflags", "+faststart", str(out)])
    run(["ffmpeg", "-y", "-hide_banner", "-ss", "1", "-i", str(out), "-frames:v", "1",
         "-vf", "scale=360:-2", str(workdir / "thumb.jpg")])


def workdir(vid: str) -> Path:
    d = config.OUTPUTS / vid
    d.mkdir(parents=True, exist_ok=True)
    return d


def process_video(vid: str, src: Path, options: dict, transcriber=transcribe):
    """Full pipeline. `options`: trim_silence, reframe (blur|crop|none), captions (bool)."""
    wd = workdir(vid)
    try:
        db.update_video(vid, stage="analyzing")
        info = probe(src)
        keep = [(0.0, info["duration"])]
        trimmed = False
        if options.get("trim_silence", True) and info["has_audio"]:
            db.update_video(vid, stage="trimming silences")
            keep = speech_segments(src, info["duration"], config.SILENCE_DB, config.SILENCE_MIN)
            trimmed = len(keep) > 1 or keep[0][0] > 0.05 or keep[0][1] < info["duration"] - 0.05
        db.update_video(vid, stage="editing")
        edited = wd / "edited.mp4"
        edit(src, edited, keep, info["has_audio"], options.get("reframe", config.REFRAME_MODE), trimmed)
        words = []
        if options.get("captions", True) and info["has_audio"]:
            db.update_video(vid, stage="transcribing")
            words = transcriber(edited, wd)
        db.update_video(vid, stage="burning captions")
        burn(edited, words, wd, wd / "final.mp4")
        new = probe(wd / "final.mp4")
        db.update_video(vid, status="ready", stage="done", words=words, duration=new["duration"], error=None)
    except Exception as e:  # noqa: BLE001
        log.exception("processing %s failed", vid)
        db.update_video(vid, status="failed", error=str(e))


def rerender(vid: str, words: list[dict]):
    wd = workdir(vid)
    db.update_video(vid, status="processing", stage="burning captions")
    try:
        burn(wd / "edited.mp4", words, wd, wd / "final.mp4")
        db.update_video(vid, status="ready", stage="done", words=words, error=None)
    except Exception as e:  # noqa: BLE001
        db.update_video(vid, status="failed", error=str(e))

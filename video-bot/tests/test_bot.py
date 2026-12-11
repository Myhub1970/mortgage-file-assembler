import json
import os
import subprocess
import time
from pathlib import Path

import pytest

os.environ["DATA_DIR"] = str(Path(__file__).parent / ".testdata")
os.environ["DRY_RUN"] = "1"
os.environ["APP_PASSWORD"] = ""

from fastapi.testclient import TestClient  # noqa: E402

from app import captions, config, db, pipeline, scheduler  # noqa: E402
from app.publishers import tiktok  # noqa: E402

FAKE_WORDS = [{"word": w, "start": i * 0.4, "end": i * 0.4 + 0.35}
              for i, w in enumerate("Hi I'm George. Let's talk about getting you pre approved today.".split())]


@pytest.fixture(scope="session")
def sample(tmp_path_factory) -> Path:
    """6s landscape clip: tone 0-2s, silence 2-4s, tone 4-6s."""
    out = tmp_path_factory.mktemp("v") / "sample.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error",
                    "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=6",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
                    "-filter_complex", "[1:a]volume='if(between(t,2,4),0,1)':eval=frame[a]",
                    "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    "-shortest", str(out)], check=True)
    return out


def test_silence_detection(sample):
    keep = pipeline.speech_segments(sample, 6.0, -35, 0.6)
    assert len(keep) == 2
    assert keep[0][1] == pytest.approx(2.1, abs=0.15)
    assert keep[1][0] == pytest.approx(3.9, abs=0.15)


def test_caption_chunks_and_ass():
    chunks = captions.chunk_words(FAKE_WORDS, 3)
    assert all(len(c) <= 3 for c in chunks)
    assert chunks[0][-1]["word"] == "George."  # breaks at sentence end
    ass = captions.build_ass(FAKE_WORDS)
    assert ass.count("Dialogue:") == len(FAKE_WORDS)
    assert captions.hex_to_ass("#FFD54A") == "&H004AD5FF"


def test_caption_edit_respaces_timing():
    lines = captions.chunks_as_text(FAKE_WORDS)
    lines[0] = "Hey, I am George."
    words = captions.apply_text_edits(FAKE_WORDS, lines)
    assert [w["word"] for w in words[:4]] == ["Hey,", "I", "am", "George."]
    assert words[0]["start"] == FAKE_WORDS[0]["start"]
    with pytest.raises(ValueError):
        captions.apply_text_edits(FAKE_WORDS, lines[:-1])


def test_tiktok_chunk_plan():
    assert tiktok.chunk_plan(10 * tiktok.MB) == (10 * tiktok.MB, 1)
    chunk, n = tiktok.chunk_plan(105 * tiktok.MB)
    assert chunk == 10 * tiktok.MB and n == 10  # last chunk carries the remainder (15 MB)


def test_full_flow(sample, monkeypatch):
    monkeypatch.setattr(pipeline, "transcribe", lambda video, wd: FAKE_WORDS)
    monkeypatch.setattr(pipeline.process_video, "__defaults__", (lambda v, w: FAKE_WORDS,))
    with TestClient(__import__("app.main", fromlist=["app"]).app) as client:
        with open(sample, "rb") as f:
            vid = client.post("/api/videos", files={"file": ("sample.mp4", f, "video/mp4")},
                              data={"trim_silence": "true", "reframe": "blur", "add_captions": "true"}).json()["id"]
        for _ in range(120):
            v = client.get(f"/api/videos/{vid}").json()
            if v["status"] != "processing":
                break
            time.sleep(0.5)
        assert v["status"] == "ready", v["error"]
        assert v["duration"] < 5.0  # ~2s of silence removed
        info = json.loads(subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams",
                                          str(config.OUTPUTS / vid / "final.mp4")], capture_output=True, text=True).stdout)
        vs = next(s for s in info["streams"] if s["codec_type"] == "video")
        assert (vs["width"], vs["height"]) == (1080, 1920)
        assert client.get(f"/media/{vid}/final.mp4").status_code == 200

        r = client.post(f"/api/videos/{vid}/schedule", json={"platforms": ["youtube", "tiktok"],
                        "title": "Test", "description": "desc", "publish_at": "2020-01-01T00:00:00Z"})
        assert r.status_code == 200
        scheduler.run_due_posts()
        posts = client.get(f"/api/videos/{vid}").json()["posts"]
        assert {p["status"] for p in posts} == {"published"}
        assert all(p["remote_id"].startswith("dry-run") for p in posts)

        assert client.post(f"/api/videos/{vid}/schedule", json={"platforms": ["myspace"]}).status_code == 400
        assert client.delete(f"/api/videos/{vid}").status_code == 200

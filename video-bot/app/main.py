import json
import logging
import secrets
import shutil
import threading
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from pydantic import BaseModel

from . import captions, config, db, pipeline, scheduler
from .publishers import PUBLISHERS, is_connected, tiktok, youtube

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
STATIC = Path(__file__).parent / "static"
PLATFORMS = list(PUBLISHERS)
_oauth_states: set[str] = set()


@asynccontextmanager
async def lifespan(_app):
    db.init()
    db.execute("UPDATE videos SET status='failed', error='server restarted during processing' WHERE status='processing'")
    scheduler.start()
    yield
    scheduler.stop()


app = FastAPI(title="Video Bot", lifespan=lifespan)
security = HTTPBasic(auto_error=False)


def auth(creds: HTTPBasicCredentials | None = Depends(security)):
    if not config.APP_PASSWORD:
        return
    if not creds or not secrets.compare_digest(creds.password.encode(), config.APP_PASSWORD.encode()):
        raise HTTPException(401, "Login required", headers={"WWW-Authenticate": "Basic"})


Auth = Depends(auth)


def video_or_404(vid: str) -> dict:
    v = db.one("SELECT * FROM videos WHERE id=?", (vid,))
    if not v:
        raise HTTPException(404, "video not found")
    return v


def serialize(v: dict) -> dict:
    words = json.loads(v["words"] or "[]")
    v = {**v, "options": json.loads(v["options"] or "{}"), "words": None,
         "caption_lines": captions.chunks_as_text(words),
         "transcript": " ".join(w["word"].strip() for w in words)}
    v["posts"] = db.query("SELECT * FROM posts WHERE video_id=? ORDER BY publish_at", (v["id"],))
    return v


@app.get("/", dependencies=[Auth])
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/status", dependencies=[Auth])
def status():
    return {"platforms": {p: is_connected(p) for p in PLATFORMS}, "timezone": config.TIMEZONE,
            "dry_run": config.DRY_RUN, "captions_ready": bool(config.OPENAI_API_KEY),
            "can_connect": {"youtube": bool(config.YOUTUBE_CLIENT_ID), "tiktok": bool(config.TIKTOK_CLIENT_KEY)}}


@app.post("/api/videos", dependencies=[Auth])
def upload(file: UploadFile = File(...), trim_silence: bool = Form(True),
           reframe: str = Form("blur"), add_captions: bool = Form(True)):
    if reframe not in ("blur", "crop"):
        raise HTTPException(400, "reframe must be blur or crop")
    vid = uuid.uuid4().hex[:12]
    ext = Path(file.filename or "video.mp4").suffix.lower() or ".mp4"
    src = config.UPLOADS / f"{vid}{ext}"
    with open(src, "wb") as f:
        shutil.copyfileobj(file.file, f)
    options = {"trim_silence": trim_silence, "reframe": reframe, "captions": add_captions}
    db.execute("INSERT INTO videos(id,original_name,status,stage,options,words,created_at) VALUES(?,?,?,?,?,?,?)",
               (vid, file.filename, "processing", "queued", json.dumps(options), "[]", db.now()))
    threading.Thread(target=pipeline.process_video, args=(vid, src, options), daemon=True).start()
    return {"id": vid}


@app.get("/api/videos", dependencies=[Auth])
def list_videos():
    return [serialize(v) for v in db.query("SELECT * FROM videos ORDER BY created_at DESC LIMIT 100")]


@app.get("/api/videos/{vid}", dependencies=[Auth])
def get_video(vid: str):
    return serialize(video_or_404(vid))


@app.get("/media/{vid}/{name}", dependencies=[Auth])
def media(vid: str, name: str):
    video_or_404(vid)
    if name not in ("final.mp4", "thumb.jpg"):
        raise HTTPException(404)
    path = config.OUTPUTS / vid / name
    if not path.exists():
        raise HTTPException(404)
    return FileResponse(path)


class CaptionEdit(BaseModel):
    lines: list[str]


@app.put("/api/videos/{vid}/captions", dependencies=[Auth])
def edit_captions(vid: str, body: CaptionEdit):
    v = video_or_404(vid)
    if v["status"] != "ready":
        raise HTTPException(409, "video is not ready")
    try:
        words = captions.apply_text_edits(json.loads(v["words"] or "[]"), body.lines)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    db.update_video(vid, status="processing", stage="burning captions")
    threading.Thread(target=pipeline.rerender, args=(vid, words), daemon=True).start()
    return {"ok": True}


class ScheduleReq(BaseModel):
    platforms: list[str]
    publish_at: datetime | None = None  # None = post now
    title: str = ""
    description: str = ""


@app.post("/api/videos/{vid}/schedule", dependencies=[Auth])
def schedule(vid: str, body: ScheduleReq):
    v = video_or_404(vid)
    if v["status"] != "ready":
        raise HTTPException(409, "video is not ready yet")
    bad = [p for p in body.platforms if p not in PLATFORMS]
    if bad or not body.platforms:
        raise HTTPException(400, f"choose platforms from {PLATFORMS}")
    missing = [p for p in body.platforms if not config.DRY_RUN and not is_connected(p)]
    if missing:
        raise HTTPException(400, f"not connected yet: {', '.join(missing)}")
    when = body.publish_at or datetime.now(timezone.utc)
    if when.tzinfo is None:
        raise HTTPException(400, "publish_at must include a timezone")
    when = when.astimezone(timezone.utc).isoformat(timespec="seconds")
    ids = [db.execute("""INSERT INTO posts(video_id,platform,publish_at,title,description,status,updated_at)
                         VALUES(?,?,?,?,?,'scheduled',?)""",
                      (vid, p, when, body.title, body.description, db.now())) for p in body.platforms]
    return {"post_ids": ids}


@app.post("/api/posts/{pid}/cancel", dependencies=[Auth])
def cancel(pid: int):
    db.execute("UPDATE posts SET status='cancelled', updated_at=? WHERE id=? AND status='scheduled'", (db.now(), pid))
    return {"ok": True}


@app.post("/api/posts/{pid}/retry", dependencies=[Auth])
def retry(pid: int):
    db.execute("UPDATE posts SET status='scheduled', attempts=0, publish_at=?, updated_at=? WHERE id=? AND status='failed'",
               (db.now(), db.now(), pid))
    return {"ok": True}


@app.delete("/api/videos/{vid}", dependencies=[Auth])
def delete_video(vid: str):
    video_or_404(vid)
    db.execute("DELETE FROM posts WHERE video_id=? AND status IN ('scheduled','failed','cancelled')", (vid,))
    db.execute("DELETE FROM videos WHERE id=?", (vid,))
    shutil.rmtree(config.OUTPUTS / vid, ignore_errors=True)
    for f in config.UPLOADS.glob(f"{vid}.*"):
        f.unlink(missing_ok=True)
    return {"ok": True}


# ---- OAuth connect flows ----
@app.get("/auth/{platform}", dependencies=[Auth])
def connect(platform: str):
    mod = {"youtube": youtube, "tiktok": tiktok}.get(platform)
    if not mod:
        raise HTTPException(404)
    state = secrets.token_urlsafe(16)
    _oauth_states.add(state)
    return RedirectResponse(mod.auth_url(state))


@app.get("/auth/{platform}/callback", dependencies=[Auth])
def callback(platform: str, code: str = "", state: str = "", error: str = ""):
    mod = {"youtube": youtube, "tiktok": tiktok}.get(platform)
    if not mod:
        raise HTTPException(404)
    if error or state not in _oauth_states:
        raise HTTPException(400, f"connection failed: {error or 'invalid state'}")
    _oauth_states.discard(state)
    mod.handle_callback(code)
    return RedirectResponse("/?connected=" + platform)

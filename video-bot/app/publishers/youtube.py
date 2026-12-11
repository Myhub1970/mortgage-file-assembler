"""YouTube Shorts upload via the YouTube Data API v3 (resumable upload)."""
from pathlib import Path
from urllib.parse import urlencode

import httpx

from .. import config, db

SCOPE = "https://www.googleapis.com/auth/youtube.upload"
REDIRECT = lambda: f"{config.PUBLIC_BASE_URL}/auth/youtube/callback"  # noqa: E731


def connected() -> bool:
    return bool(db.get_token("youtube"))


def auth_url(state: str) -> str:
    return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode({
        "client_id": config.YOUTUBE_CLIENT_ID, "redirect_uri": REDIRECT(), "response_type": "code",
        "scope": SCOPE, "access_type": "offline", "prompt": "consent", "state": state})


def handle_callback(code: str):
    r = httpx.post("https://oauth2.googleapis.com/token", data={
        "code": code, "client_id": config.YOUTUBE_CLIENT_ID, "client_secret": config.YOUTUBE_CLIENT_SECRET,
        "redirect_uri": REDIRECT(), "grant_type": "authorization_code"}, timeout=30)
    r.raise_for_status()
    db.set_token("youtube", {"refresh_token": r.json()["refresh_token"]})


def _access_token() -> str:
    tok = db.get_token("youtube")
    if not tok:
        raise RuntimeError("YouTube is not connected")
    r = httpx.post("https://oauth2.googleapis.com/token", data={
        "client_id": config.YOUTUBE_CLIENT_ID, "client_secret": config.YOUTUBE_CLIENT_SECRET,
        "refresh_token": tok["refresh_token"], "grant_type": "refresh_token"}, timeout=30)
    r.raise_for_status()
    return r.json()["access_token"]


def publish(post: dict, video: Path) -> str:
    token = _access_token()
    title = (post["title"] or "New video")[:95]
    desc = post["description"] or ""
    if "#shorts" not in (title + desc).lower():
        desc = (desc + "\n\n#Shorts").strip()
    meta = {"snippet": {"title": title, "description": desc[:4900], "categoryId": "22"},
            "status": {"privacyStatus": "public", "selfDeclaredMadeForKids": False}}
    size = video.stat().st_size
    init = httpx.post(
        "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
        headers={"Authorization": f"Bearer {token}", "X-Upload-Content-Type": "video/mp4",
                 "X-Upload-Content-Length": str(size)}, json=meta, timeout=60)
    init.raise_for_status()
    with open(video, "rb") as f:
        up = httpx.put(init.headers["Location"], content=f.read(),
                       headers={"Authorization": f"Bearer {token}", "Content-Type": "video/mp4"}, timeout=1800)
    up.raise_for_status()
    return up.json()["id"]

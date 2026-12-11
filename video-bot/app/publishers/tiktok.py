"""TikTok via the Content Posting API (direct post, FILE_UPLOAD)."""
import time
from pathlib import Path
from urllib.parse import urlencode

import httpx

from .. import config, db

API = "https://open.tiktokapis.com/v2"
REDIRECT = lambda: f"{config.PUBLIC_BASE_URL}/auth/tiktok/callback"  # noqa: E731
MB = 1024 * 1024


def connected() -> bool:
    return bool(db.get_token("tiktok"))


def auth_url(state: str) -> str:
    return "https://www.tiktok.com/v2/auth/authorize/?" + urlencode({
        "client_key": config.TIKTOK_CLIENT_KEY, "response_type": "code", "redirect_uri": REDIRECT(),
        "scope": "user.info.basic,video.publish", "state": state})


def _save(data: dict):
    data["expires_at"] = time.time() + int(data.get("expires_in", 86400)) - 120
    db.set_token("tiktok", data)


def handle_callback(code: str):
    r = httpx.post(f"{API}/oauth/token/", data={
        "client_key": config.TIKTOK_CLIENT_KEY, "client_secret": config.TIKTOK_CLIENT_SECRET,
        "code": code, "grant_type": "authorization_code", "redirect_uri": REDIRECT()}, timeout=30)
    r.raise_for_status()
    _save(r.json())


def _access_token() -> str:
    tok = db.get_token("tiktok")
    if not tok:
        raise RuntimeError("TikTok is not connected")
    if time.time() < tok.get("expires_at", 0):
        return tok["access_token"]
    r = httpx.post(f"{API}/oauth/token/", data={
        "client_key": config.TIKTOK_CLIENT_KEY, "client_secret": config.TIKTOK_CLIENT_SECRET,
        "grant_type": "refresh_token", "refresh_token": tok["refresh_token"]}, timeout=30)
    r.raise_for_status()
    _save(r.json())
    return r.json()["access_token"]


def chunk_plan(size: int) -> tuple[int, int]:
    """TikTok rules: chunks 5-64 MB, the last may be up to 128 MB; files under 64 MB go in one chunk."""
    if size <= 64 * MB:
        return size, 1
    chunk = 10 * MB
    return chunk, size // chunk


def publish(post: dict, video: Path) -> str:
    token = _access_token()
    size = video.stat().st_size
    chunk, count = chunk_plan(size)
    title = "\n\n".join(x for x in (post["title"], post["description"]) if x)[:2200]
    r = httpx.post(f"{API}/post/publish/video/init/", timeout=60,
                   headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=UTF-8"},
                   json={"post_info": {"title": title, "privacy_level": config.TIKTOK_PRIVACY,
                                       "disable_comment": False, "disable_duet": False, "disable_stitch": False},
                         "source_info": {"source": "FILE_UPLOAD", "video_size": size,
                                         "chunk_size": chunk, "total_chunk_count": count}})
    body = r.json()
    if r.status_code >= 400 or body.get("error", {}).get("code") not in (None, "ok"):
        raise RuntimeError(f"TikTok init failed: {body}")
    publish_id, upload_url = body["data"]["publish_id"], body["data"]["upload_url"]
    with open(video, "rb") as f:
        for i in range(count):
            start = i * chunk
            end = size - 1 if i == count - 1 else start + chunk - 1
            f.seek(start)
            data = f.read(end - start + 1)
            u = httpx.put(upload_url, content=data, timeout=900, headers={
                "Content-Type": "video/mp4", "Content-Range": f"bytes {start}-{end}/{size}"})
            if u.status_code >= 400:
                raise RuntimeError(f"TikTok upload failed: {u.status_code} {u.text[:300]}")
    for _ in range(60):
        s = httpx.post(f"{API}/post/publish/status/fetch/", json={"publish_id": publish_id}, timeout=30,
                       headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=UTF-8"}).json()
        status = s.get("data", {}).get("status")
        if status == "PUBLISH_COMPLETE":
            return publish_id
        if status == "FAILED":
            raise RuntimeError(f"TikTok publish failed: {s['data'].get('fail_reason')}")
        time.sleep(10)
    return publish_id  # still processing; TikTok will finish it


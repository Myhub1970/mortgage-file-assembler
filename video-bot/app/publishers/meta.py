"""Instagram Reels and Facebook Page Reels via the Meta Graph API, using direct (resumable) uploads."""
import time
from pathlib import Path

import httpx

from .. import config

GRAPH = lambda: f"https://graph.facebook.com/{config.META_GRAPH_VERSION}"  # noqa: E731


def instagram_connected() -> bool:
    return bool(config.META_IG_USER_ID and config.META_PAGE_TOKEN)


def facebook_connected() -> bool:
    return bool(config.META_PAGE_ID and config.META_PAGE_TOKEN)


def _caption(post: dict) -> str:
    return "\n\n".join(x for x in (post["title"], post["description"]) if x)[:2200]


def _check(r: httpx.Response) -> dict:
    if r.status_code >= 400:
        raise RuntimeError(f"Meta API error {r.status_code}: {r.text[:500]}")
    return r.json()


def _upload(url: str, video: Path):
    size = video.stat().st_size
    with open(video, "rb") as f:
        _check(httpx.post(url, content=f.read(), timeout=1800, headers={
            "Authorization": f"OAuth {config.META_PAGE_TOKEN}", "offset": "0", "file_size": str(size)}))


def publish_instagram(post: dict, video: Path) -> str:
    if not instagram_connected():
        raise RuntimeError("Instagram is not configured")
    tok = config.META_PAGE_TOKEN
    c = _check(httpx.post(f"{GRAPH()}/{config.META_IG_USER_ID}/media", data={
        "media_type": "REELS", "upload_type": "resumable", "caption": _caption(post),
        "share_to_feed": "true", "access_token": tok}, timeout=60))
    container = c["id"]
    _upload(c.get("uri") or f"https://rupload.facebook.com/ig-api-upload/{config.META_GRAPH_VERSION}/{container}", video)
    for _ in range(60):  # wait up to ~10 min for Instagram to process
        s = _check(httpx.get(f"{GRAPH()}/{container}", params={"fields": "status_code,status", "access_token": tok}))
        if s.get("status_code") == "FINISHED":
            break
        if s.get("status_code") == "ERROR":
            raise RuntimeError(f"Instagram processing failed: {s.get('status')}")
        time.sleep(10)
    else:
        raise RuntimeError("Instagram processing timed out")
    p = _check(httpx.post(f"{GRAPH()}/{config.META_IG_USER_ID}/media_publish",
                          data={"creation_id": container, "access_token": tok}, timeout=60))
    return p["id"]


def publish_facebook(post: dict, video: Path) -> str:
    if not facebook_connected():
        raise RuntimeError("Facebook Page is not configured")
    tok, page = config.META_PAGE_TOKEN, config.META_PAGE_ID
    s = _check(httpx.post(f"{GRAPH()}/{page}/video_reels",
                          data={"upload_phase": "start", "access_token": tok}, timeout=60))
    vid = s["video_id"]
    _upload(s.get("upload_url") or f"https://rupload.facebook.com/video-upload/{config.META_GRAPH_VERSION}/{vid}", video)
    _check(httpx.post(f"{GRAPH()}/{page}/video_reels", data={
        "upload_phase": "finish", "video_id": vid, "video_state": "PUBLISHED",
        "description": _caption(post), "access_token": tok}, timeout=60))
    return vid

from pathlib import Path

from .. import config
from . import meta, tiktok, youtube

PUBLISHERS = {
    "youtube": youtube.publish,
    "instagram": meta.publish_instagram,
    "facebook": meta.publish_facebook,
    "tiktok": tiktok.publish,
}


def is_connected(platform: str) -> bool:
    return {
        "youtube": youtube.connected,
        "instagram": meta.instagram_connected,
        "facebook": meta.facebook_connected,
        "tiktok": tiktok.connected,
    }[platform]()


def publish(post: dict, video: Path) -> str:
    if config.DRY_RUN:
        return f"dry-run-{post['platform']}-{post['id']}"
    return PUBLISHERS[post["platform"]](post, video)

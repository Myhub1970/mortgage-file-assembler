"""Background loop that publishes posts when they come due, with retries."""
import logging
import threading
import time
from datetime import datetime, timedelta, timezone

from . import config, db, publishers

log = logging.getLogger("scheduler")
MAX_ATTEMPTS = 3
_stop = threading.Event()


def run_due_posts():
    now = db.now()
    due = db.query("""SELECT p.* FROM posts p JOIN videos v ON v.id=p.video_id
                      WHERE p.status='scheduled' AND p.publish_at<=? AND v.status='ready'
                      ORDER BY p.publish_at""", (now,))
    for post in due:
        db.execute("UPDATE posts SET status='publishing', updated_at=? WHERE id=?", (db.now(), post["id"]))
        video = config.OUTPUTS / post["video_id"] / "final.mp4"
        try:
            remote = publishers.publish(post, video)
            db.execute("UPDATE posts SET status='published', remote_id=?, error=NULL, updated_at=? WHERE id=?",
                       (remote, db.now(), post["id"]))
            log.info("published post %s to %s: %s", post["id"], post["platform"], remote)
        except Exception as e:  # noqa: BLE001
            attempts = post["attempts"] + 1
            log.exception("post %s to %s failed (attempt %s)", post["id"], post["platform"], attempts)
            if attempts < MAX_ATTEMPTS:
                retry = (datetime.now(timezone.utc) + timedelta(minutes=5 * attempts)).isoformat(timespec="seconds")
                db.execute("UPDATE posts SET status='scheduled', attempts=?, error=?, publish_at=?, updated_at=? WHERE id=?",
                           (attempts, str(e)[:1000], retry, db.now(), post["id"]))
            else:
                db.execute("UPDATE posts SET status='failed', attempts=?, error=?, updated_at=? WHERE id=?",
                           (attempts, str(e)[:1000], db.now(), post["id"]))


def _loop(interval: float):
    while not _stop.is_set():
        try:
            run_due_posts()
        except Exception:  # noqa: BLE001
            log.exception("scheduler tick failed")
        _stop.wait(interval)


def start(interval: float = 20):
    # Recover posts that were mid-publish when the server stopped.
    db.execute("UPDATE posts SET status='scheduled' WHERE status='publishing'")
    threading.Thread(target=_loop, args=(interval,), daemon=True, name="scheduler").start()


def stop():
    _stop.set()

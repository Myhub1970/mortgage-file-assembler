import json
import sqlite3
import threading
from datetime import datetime, timezone

from .config import DB_PATH

_lock = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  original_name TEXT,
  status TEXT,             -- processing | ready | failed
  stage TEXT,
  error TEXT,
  options TEXT,
  words TEXT,              -- JSON list of {word,start,end}
  duration REAL,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT,
  platform TEXT,           -- youtube | instagram | facebook | tiktok
  publish_at TEXT,         -- ISO UTC
  title TEXT,
  description TEXT,
  status TEXT,             -- scheduled | publishing | published | failed | cancelled
  error TEXT,
  remote_id TEXT,
  attempts INTEGER DEFAULT 0,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS tokens (key TEXT PRIMARY KEY, value TEXT);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def conn() -> sqlite3.Connection:
    c = sqlite3.connect(DB_PATH, check_same_thread=False)
    c.row_factory = sqlite3.Row
    return c


def init():
    with _lock, conn() as c:
        c.executescript(SCHEMA)


def execute(sql: str, args=()):
    with _lock, conn() as c:
        cur = c.execute(sql, args)
        return cur.lastrowid


def query(sql: str, args=()):
    with _lock, conn() as c:
        return [dict(r) for r in c.execute(sql, args).fetchall()]


def one(sql: str, args=()):
    rows = query(sql, args)
    return rows[0] if rows else None


def update_video(vid: str, **fields):
    for k in ("options", "words"):
        if k in fields and not isinstance(fields[k], str):
            fields[k] = json.dumps(fields[k])
    cols = ", ".join(f"{k}=?" for k in fields)
    execute(f"UPDATE videos SET {cols} WHERE id=?", (*fields.values(), vid))


def get_token(key: str) -> dict | None:
    row = one("SELECT value FROM tokens WHERE key=?", (key,))
    return json.loads(row["value"]) if row else None


def set_token(key: str, value: dict):
    execute("INSERT INTO tokens(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, json.dumps(value)))

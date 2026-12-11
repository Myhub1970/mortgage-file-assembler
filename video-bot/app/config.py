import os
from pathlib import Path
from dotenv import load_dotenv

load_dotenv()


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


DATA_DIR = Path(env("DATA_DIR", "./data")).resolve()
UPLOADS = DATA_DIR / "uploads"
OUTPUTS = DATA_DIR / "outputs"
DB_PATH = DATA_DIR / "bot.db"
for d in (UPLOADS, OUTPUTS):
    d.mkdir(parents=True, exist_ok=True)

APP_PASSWORD = env("APP_PASSWORD")
PUBLIC_BASE_URL = env("PUBLIC_BASE_URL", "http://localhost:8000").rstrip("/")
TIMEZONE = env("TIMEZONE", "UTC")
DRY_RUN = env("DRY_RUN", "0") == "1"

OPENAI_API_KEY = env("OPENAI_API_KEY")
CAPTION_FONT = env("CAPTION_FONT", "DejaVu Sans")
CAPTION_HIGHLIGHT = env("CAPTION_HIGHLIGHT", "#FFD54A")
CAPTION_UPPERCASE = env("CAPTION_UPPERCASE", "1") == "1"
CAPTION_MAX_WORDS = int(env("CAPTION_MAX_WORDS", "3"))

SILENCE_DB = float(env("SILENCE_DB", "-35"))
SILENCE_MIN = float(env("SILENCE_MIN", "0.6"))
REFRAME_MODE = env("REFRAME_MODE", "blur")

YOUTUBE_CLIENT_ID = env("YOUTUBE_CLIENT_ID")
YOUTUBE_CLIENT_SECRET = env("YOUTUBE_CLIENT_SECRET")
TIKTOK_CLIENT_KEY = env("TIKTOK_CLIENT_KEY")
TIKTOK_CLIENT_SECRET = env("TIKTOK_CLIENT_SECRET")
TIKTOK_PRIVACY = env("TIKTOK_PRIVACY", "SELF_ONLY")
META_PAGE_ID = env("META_PAGE_ID")
META_IG_USER_ID = env("META_IG_USER_ID")
META_PAGE_TOKEN = env("META_PAGE_TOKEN")
META_GRAPH_VERSION = env("META_GRAPH_VERSION", "v21.0")

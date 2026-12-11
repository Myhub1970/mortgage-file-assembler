# Video Bot

Upload a video and the bot will:

1. **Trim silences**: cuts pauses longer than `SILENCE_MIN` seconds.
2. **Reframe to vertical 9:16** (1080×1920): either a blurred background or a center crop.
3. **Burn in captions**: transcribes with OpenAI Whisper and highlights each word as it's spoken (Reels/TikTok style). You can fix wrong words in the browser and re-render.
4. **Schedule posts** to **YouTube Shorts, Instagram Reels, Facebook Reels and TikTok**. Failed posts are retried up to 3 times.

Everything runs on your own server. Videos are stored in `DATA_DIR`.

## Run it

```bash
cp .env.example .env          # fill in the keys you have (see below)
docker build -t video-bot .
docker run -d -p 8000:8000 --env-file .env -v $PWD/data:/data video-bot
```

Or without Docker (needs `ffmpeg` installed):

```bash
pip install -r requirements.txt
uvicorn app.main:app --port 8000
```

Open http://localhost:8000 and log in with user `admin` and your `APP_PASSWORD`.
Start with `DRY_RUN=1` to try the whole flow without posting anything.

> The server must stay running for scheduled posts to go out. Host it on an always-on
> machine, such as a small VPS, Railway, Render or Fly.io, and point `PUBLIC_BASE_URL` at it (HTTPS is needed for OAuth).

## Connecting accounts

| Platform | What you need | How it connects |
|---|---|---|
| **Captions** | An OpenAI API key (`OPENAI_API_KEY`). Whisper costs about $0.006 per minute. | `.env` |
| **YouTube Shorts** | In Google Cloud: create a project, enable *YouTube Data API v3*, create an OAuth client of type *Web application* with redirect URI `PUBLIC_BASE_URL/auth/youtube/callback`, and put the ID and secret in `.env`. | Click **Connect** next to YouTube in the app header. |
| **TikTok** | At developers.tiktok.com: create an app, add *Login Kit* and *Content Posting API* (Direct Post), set redirect URI `PUBLIC_BASE_URL/auth/tiktok/callback`, and put the client key and secret in `.env`. | Click **Connect** next to TikTok. |
| **Instagram + Facebook** | An Instagram **Business/Creator** account linked to a Facebook **Page**. Create a Meta app with permissions `instagram_basic`, `instagram_content_publish`, `pages_manage_posts`, `pages_read_engagement` and `pages_show_list`. Generate a **long-lived Page access token** and set `META_PAGE_TOKEN`, `META_PAGE_ID` and `META_IG_USER_ID`. | `.env` |

### Platform limits to know

- **TikTok:** until TikTok audits your app, posts can only be private (`TIKTOK_PRIVACY=SELF_ONLY`). Apply for the audit to post publicly.
- **YouTube:** new API projects get roughly 6 uploads a day of quota. You can request more in Google Cloud.
- **Instagram:** at most 50 API posts per 24 hours. Reels must be 3–90 seconds for full distribution.
- **Meta:** until your Meta app passes App Review, posting only works for accounts that have a role on the app (such as your own).

## Tests

```bash
pip install -r requirements.txt && python -m pytest -q
```

The tests build a synthetic video and run the whole pipeline (silence trim, reframe, captions, schedule, dry-run publish) without any API keys.

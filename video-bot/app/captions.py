"""Turn word timestamps into a styled .ass subtitle file with a word-by-word highlight."""
from . import config

HEADER = """[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,{font},{size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,80,80,{margin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


def hex_to_ass(color: str) -> str:
    c = color.lstrip("#")
    r, g, b = c[0:2], c[2:4], c[4:6]
    return f"&H00{b}{g}{r}".upper()


def ts(t: float) -> str:
    t = max(0.0, t)
    cs = int(round(t * 100))
    h, cs = divmod(cs, 360000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def clean(word: str) -> str:
    w = word.strip().replace("\\", "").replace("{", "(").replace("}", ")")
    return w.upper() if config.CAPTION_UPPERCASE else w


def chunk_words(words: list[dict], max_words: int | None = None) -> list[list[dict]]:
    """Group words into short on-screen phrases."""
    max_words = max_words or config.CAPTION_MAX_WORDS
    chunks, cur = [], []
    for w in words:
        if not w.get("word", "").strip():
            continue
        if cur:
            prev = cur[-1]
            gap = w["start"] - prev["end"]
            if (len(cur) >= max_words or gap > 0.5
                    or prev["word"].strip()[-1:] in ".?!,"
                    or w["end"] - cur[0]["start"] > 2.2):
                chunks.append(cur)
                cur = []
        cur.append(w)
    if cur:
        chunks.append(cur)
    return chunks


def build_ass(words: list[dict], font: str | None = None, highlight: str | None = None) -> str:
    font = font or config.CAPTION_FONT
    hl = hex_to_ass(highlight or config.CAPTION_HIGHLIGHT)
    out = [HEADER.format(font=font, size=84, margin=560)]
    chunks = chunk_words(words)
    for ci, chunk in enumerate(chunks):
        next_start = chunks[ci + 1][0]["start"] if ci + 1 < len(chunks) else None
        for i, w in enumerate(chunk):
            start = w["start"]
            if i + 1 < len(chunk):
                end = chunk[i + 1]["start"]
            else:
                end = w["end"] + 0.25
                if next_start is not None:
                    end = min(end, next_start)
            if end <= start:
                end = start + 0.05
            parts = []
            for j, x in enumerate(chunk):
                t = clean(x["word"])
                if j == i:
                    parts.append(f"{{\\c{hl}\\fscx112\\fscy112}}{t}{{\\c&H00FFFFFF&\\fscx100\\fscy100}}")
                else:
                    parts.append(t)
            out.append(f"Dialogue: 0,{ts(start)},{ts(end)},Cap,,0,0,0,,{' '.join(parts)}")
    return "\n".join(out) + "\n"


def chunks_as_text(words: list[dict]) -> list[str]:
    return [" ".join(w["word"].strip() for w in c) for c in chunk_words(words)]


def apply_text_edits(words: list[dict], new_lines: list[str]) -> list[dict]:
    """Replace each caption phrase with edited text, spreading its time evenly across the new words."""
    chunks = chunk_words(words)
    if len(new_lines) != len(chunks):
        raise ValueError("number of caption lines changed")
    result = []
    for chunk, line in zip(chunks, new_lines):
        toks = line.split()
        if not toks:
            continue
        if toks == [w["word"].strip() for w in chunk]:
            result.extend(chunk)
            continue
        start, end = chunk[0]["start"], chunk[-1]["end"]
        step = (end - start) / len(toks)
        for k, t in enumerate(toks):
            result.append({"word": t, "start": round(start + k * step, 3), "end": round(start + (k + 1) * step, 3)})
    return result

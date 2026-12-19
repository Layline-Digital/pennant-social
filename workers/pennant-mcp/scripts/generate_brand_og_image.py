#!/usr/bin/env python3
"""Render the brand MCP 1200x630 og:image from design-tokens.json.

Uses Pillow already installed on the workstation. No extra packages.
The card carries Layline Digital copy only.
"""

from __future__ import annotations

import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3]
TOKEN_PATH = ROOT / "sites" / "pennant-landing" / "design-tokens.json"
OUTPUT = Path(__file__).resolve().parents[1] / "public" / "og-image.png"
WIDTH = 1200
HEIGHT = 630
SCALE = 2


def parse_color(value: str) -> tuple[int, int, int, int]:
    raw = value.strip()
    if raw.startswith("#") and len(raw) == 7:
        return tuple(int(raw[i : i + 2], 16) for i in (1, 3, 5)) + (255,)
    if raw.startswith("rgba"):
        parts = raw[raw.find("(") + 1 : raw.find(")")].split(",")
        red, green, blue = (int(float(part)) for part in parts[:3])
        alpha = int(round(float(parts[3]) * 255))
        return red, green, blue, alpha
    raise ValueError(f"Unsupported color: {value}")


def load_tokens() -> dict[str, tuple[int, int, int, int]]:
    payload = json.loads(TOKEN_PATH.read_text(encoding="utf-8"))
    props = payload["cssCustomProperties"]
    return {name: parse_color(value) for name, value in props.items()}


def font(size: int, weight: str) -> ImageFont.FreeTypeFont:
    filename = "segoeuib.ttf" if weight == "bold" else "consola.ttf" if weight == "mono" else "segoeui.ttf"
    path = Path(r"C:\Windows\Fonts") / filename
    return ImageFont.truetype(str(path), size)


def flag_points(x: float, y: float, width: float, height: float) -> list[tuple[float, float]]:
    return [
        (x, y),
        (x + width, y + height / 2),
        (x, y + height),
        (x + width * 0.25, y + height / 2),
    ]


def render_png(tokens: dict[str, tuple[int, int, int, int]]) -> Image.Image:
    scale = SCALE
    image = Image.new("RGBA", (WIDTH * scale, HEIGHT * scale), tokens["--bg"])
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 14 * scale, HEIGHT * scale), fill=tokens["--accent"])

    card = (
        48 * scale,
        48 * scale,
        (WIDTH - 48) * scale,
        (HEIGHT - 48) * scale,
    )
    draw.rounded_rectangle(
        card,
        radius=8 * scale,
        fill=tokens["--card"],
        outline=tokens["--border-bright"],
        width=max(1, scale),
    )

    flag = [(x * scale, y * scale) for x, y in flag_points(88, 96, 56, 56)]
    draw.polygon(flag, fill=tokens["--accent"])

    kicker_font = font(22 * scale, "bold")
    title_font = font(52 * scale, "bold")
    body_font = font(26 * scale, "regular")
    mono_font = font(22 * scale, "mono")
    foot_font = font(20 * scale, "regular")

    draw.text((164 * scale, 108 * scale), "PENNANT MCP", font=kicker_font, fill=tokens["--text-main"])
    draw.text((88 * scale, 196 * scale), "Hosted tenant nodes", font=title_font, fill=tokens["--text-main"])
    draw.rectangle((88 * scale, 276 * scale, 280 * scale, 282 * scale), fill=tokens["--accent"])
    draw.text(
        (88 * scale, 312 * scale),
        "Public notes over Streamable HTTP JSON-RPC",
        font=body_font,
        fill=tokens["--text-sub"],
    )

    chip = (88 * scale, 384 * scale, 620 * scale, 456 * scale)
    draw.rounded_rectangle(
        chip,
        radius=4 * scale,
        fill=tokens["--bg"],
        outline=tokens["--border"],
        width=max(1, scale),
    )
    draw.text((112 * scale, 406 * scale), "Streamable HTTP JSON-RPC", font=mono_font, fill=tokens["--green"])
    draw.text((88 * scale, 500 * scale), "Layline Digital", font=foot_font, fill=tokens["--text-sub"])

    resized = image.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS)
    return resized.convert("RGB")


def main() -> None:
    tokens = load_tokens()
    image = render_png(tokens)
    if image.size != (WIDTH, HEIGHT):
        raise SystemExit(f"Expected {WIDTH}x{HEIGHT}, got {image.size}")
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    image.save(OUTPUT, format="PNG", optimize=True)
    print(f"wrote {OUTPUT} {image.size[0]}x{image.size[1]}")


if __name__ == "__main__":
    main()

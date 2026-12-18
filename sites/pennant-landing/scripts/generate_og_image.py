#!/usr/bin/env python3
"""Render the Pennant 1200x630 og:image from design-tokens.json.

Uses Pillow already installed on the workstation. No extra packages.
"""

from __future__ import annotations

import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3]
TOKEN_PATH = ROOT / "sites" / "pennant-landing" / "design-tokens.json"
WIDTH = 1200
HEIGHT = 630
SCALE = 2

OUTPUTS = [
    ROOT / "sites" / "pennant-landing" / "og-image.png",
    ROOT / "sites" / "pennant-landing" / "dist" / "og-image.png",
    ROOT / "sites" / "pennant-landing" / "mcp" / "og-image.png",
    ROOT / "sites" / "pennant-landing" / "dist" / "mcp" / "og-image.png",
    ROOT / "apps" / "hoist-web" / "og-image.png",
    ROOT / "apps" / "hoist-web" / "dist" / "assets" / "og-image.png",
]
SVG_PATH = ROOT / "sites" / "pennant-landing" / "og-image.svg"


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


def svg_points(points: list[tuple[float, float]]) -> str:
    return " ".join(f"{x:.1f},{y:.1f}" for x, y in points)


def hex_color(color: tuple[int, int, int, int]) -> str:
    return "#{:02x}{:02x}{:02x}".format(*color[:3])


def write_svg(tokens: dict[str, tuple[int, int, int, int]]) -> None:
    bg = hex_color(tokens["--bg"])
    card = hex_color(tokens["--card"])
    border = hex_color(tokens["--border"])
    accent = hex_color(tokens["--accent"])
    green = hex_color(tokens["--green"])
    text = hex_color(tokens["--text-main"])
    sub = hex_color(tokens["--text-sub"])
    flag = svg_points(flag_points(72, 78, 64, 64))
    protocols = ["Bluesky", "Mastodon", "Nostr", "Matrix"]
    chips = []
    x = 72
    for name in protocols:
        chips.append(
            f'<rect x="{x}" y="292" width="180" height="52" rx="4" fill="{card}" stroke="{border}"/>'
            f'<text x="{x + 90}" y="324" text-anchor="middle" fill="{text}" '
            f'font-family="Segoe UI, sans-serif" font-size="22" font-weight="700">{name}</text>'
        )
        x += 196
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="{bg}"/>
  <rect width="14" height="630" fill="{accent}"/>
  <polygon points="{flag}" fill="{accent}"/>
  <text x="160" y="124" fill="{text}" font-family="Segoe UI, sans-serif" font-size="54" font-weight="700" letter-spacing="4">PENNANT</text>
  <text x="72" y="230" fill="{sub}" font-family="Segoe UI, sans-serif" font-size="28">Local command deck for Bluesky, Mastodon, Nostr, and Matrix</text>
  {''.join(chips)}
  <text x="72" y="430" fill="{green}" font-family="Segoe UI, sans-serif" font-size="24" font-weight="700">Posted using @Pennant</text>
  <text x="72" y="492" fill="{text}" font-family="Consolas, monospace" font-size="22">pennant.laylinedigital.com</text>
  <text x="72" y="540" fill="{sub}" font-family="Segoe UI, sans-serif" font-size="20">Alan Woodyard</text>
</svg>
"""
    SVG_PATH.write_text(svg, encoding="utf-8")


def render_png(tokens: dict[str, tuple[int, int, int, int]]) -> Image.Image:
    scale = SCALE
    image = Image.new("RGBA", (WIDTH * scale, HEIGHT * scale), tokens["--bg"])
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 14 * scale, HEIGHT * scale), fill=tokens["--accent"])

    flag = [(x * scale, y * scale) for x, y in flag_points(72, 78, 64, 64)]
    draw.polygon(flag, fill=tokens["--accent"])

    title_font = font(54 * scale, "bold")
    body_font = font(28 * scale, "regular")
    chip_font = font(22 * scale, "bold")
    green_font = font(24 * scale, "bold")
    mono_font = font(22 * scale, "mono")
    author_font = font(20 * scale, "regular")

    draw.text((160 * scale, 76 * scale), "PENNANT", font=title_font, fill=tokens["--text-main"])
    draw.text(
        (72 * scale, 200 * scale),
        "Local command deck for Bluesky, Mastodon, Nostr, and Matrix",
        font=body_font,
        fill=tokens["--text-sub"],
    )

    protocols = ["Bluesky", "Mastodon", "Nostr", "Matrix"]
    chip_x = 72 * scale
    chip_y = 292 * scale
    chip_w = 180 * scale
    chip_h = 52 * scale
    gap = 16 * scale
    for name in protocols:
        draw.rounded_rectangle(
            (chip_x, chip_y, chip_x + chip_w, chip_y + chip_h),
            radius=4 * scale,
            fill=tokens["--card"],
            outline=tokens["--border"],
            width=max(1, scale),
        )
        bbox = draw.textbbox((0, 0), name, font=chip_font)
        text_w = bbox[2] - bbox[0]
        text_h = bbox[3] - bbox[1]
        draw.text(
            (chip_x + (chip_w - text_w) / 2, chip_y + (chip_h - text_h) / 2 - bbox[1]),
            name,
            font=chip_font,
            fill=tokens["--text-main"],
        )
        chip_x += chip_w + gap

    draw.text((72 * scale, 404 * scale), "Posted using @Pennant", font=green_font, fill=tokens["--green"])
    draw.text((72 * scale, 468 * scale), "pennant.laylinedigital.com", font=mono_font, fill=tokens["--text-main"])
    draw.text((72 * scale, 516 * scale), "Alan Woodyard", font=author_font, fill=tokens["--text-sub"])

    resized = image.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS)
    return resized.convert("RGB")


def copy_mcp_page() -> None:
    source = ROOT / "sites" / "pennant-landing" / "mcp" / "index.html"
    target = ROOT / "sites" / "pennant-landing" / "dist" / "mcp" / "index.html"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(source.read_bytes())
    print(f"copied {target}")


def main() -> None:
    copy_mcp_page()
    tokens = load_tokens()
    write_svg(tokens)
    image = render_png(tokens)
    if image.size != (WIDTH, HEIGHT):
        raise SystemExit(f"Expected {WIDTH}x{HEIGHT}, got {image.size}")
    for path in OUTPUTS:
        path.parent.mkdir(parents=True, exist_ok=True)
        image.save(path, format="PNG", optimize=True)
        print(f"wrote {path} {image.size[0]}x{image.size[1]}")
    print(f"wrote {SVG_PATH}")


if __name__ == "__main__":
    main()

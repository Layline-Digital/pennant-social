#!/usr/bin/env python3
"""Render the Pennant Social 1500x500 Bluesky banner.

Text starts at x=420 so the circular profile photo does not cover headlines.
Uses Pillow already installed on the workstation. No extra packages.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
WIDTH = 1500
HEIGHT = 500
SCALE = 2
TEXT_X = 420

OUTPUTS = [
    ROOT / "brand" / "pennant-banner.png",
    ROOT / ".github" / "assets" / "pennant-banner.png",
    ROOT / "sites" / "pennant-landing" / "dist" / "banner.png",
]


def font(size: int, weight: str) -> ImageFont.FreeTypeFont:
    filename = "segoeuib.ttf" if weight == "bold" else "segoeui.ttf"
    path = Path(r"C:\Windows\Fonts") / filename
    return ImageFont.truetype(str(path), size)


def lerp(a: int, b: int, t: float) -> int:
    return int(round(a + (b - a) * t))


def mix(c1: tuple[int, int, int], c2: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return (lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t))


def render() -> Image.Image:
    scale = SCALE
    image = Image.new("RGB", (WIDTH * scale, HEIGHT * scale), (7, 16, 24))
    draw = ImageDraw.Draw(image)

    left = (7, 16, 24)
    mid = (11, 21, 36)
    right = (16, 36, 58)
    for x in range(WIDTH * scale):
        t = x / max(1, WIDTH * scale - 1)
        color = mix(left, mid, t / 0.55) if t < 0.55 else mix(mid, right, (t - 0.55) / 0.45)
        draw.line((x, 0, x, HEIGHT * scale), fill=color)

    grid = (22, 48, 73)
    step = 40 * scale
    for x in range(0, WIDTH * scale, step):
        draw.line((x, 0, x, HEIGHT * scale), fill=grid)
    for y in range(0, HEIGHT * scale, step):
        draw.line((0, y, WIDTH * scale, y), fill=grid)

    eyebrow = font(18 * scale, "bold")
    title = font(64 * scale, "bold")
    body = font(22 * scale, "regular")
    chip = font(14 * scale, "bold")

    draw.text((TEXT_X * scale, 148 * scale), "QUAD-PROTOCOL COMMAND DECK", font=eyebrow, fill=(61, 183, 240))
    draw.text((TEXT_X * scale, 196 * scale), "PENNANT SOCIAL", font=title, fill=(255, 255, 255))
    draw.text(
        (TEXT_X * scale, 278 * scale),
        "Dispatch to Bluesky, Mastodon, Nostr, and Matrix from one local deck.",
        font=body,
        fill=(197, 212, 228),
    )

    chips = [("BLUESKY", 118), ("MASTODON", 132), ("NOSTR", 100), ("MATRIX", 112)]
    chip_x = TEXT_X * scale
    chip_y = 338 * scale
    chip_h = 36 * scale
    gap = 12 * scale
    for label, width in chips:
        chip_w = width * scale
        draw.rounded_rectangle(
            (chip_x, chip_y, chip_x + chip_w, chip_y + chip_h),
            radius=4 * scale,
            outline=(42, 111, 154),
            width=max(1, scale),
        )
        bbox = draw.textbbox((0, 0), label, font=chip)
        text_w = bbox[2] - bbox[0]
        text_h = bbox[3] - bbox[1]
        draw.text(
            (chip_x + (chip_w - text_w) / 2, chip_y + (chip_h - text_h) / 2 - bbox[1]),
            label,
            font=chip,
            fill=(61, 183, 240),
        )
        chip_x += chip_w + gap

    card = (1128 * scale, 86 * scale, 1420 * scale, 378 * scale)
    draw.rounded_rectangle(card, radius=48 * scale, fill=(11, 21, 34))

    mast_x = 1216 * scale
    draw.line((mast_x, 156 * scale, mast_x, 308 * scale), fill=(138, 160, 184), width=8 * scale)
    draw.ellipse(
        (mast_x - 9 * scale, 156 * scale - 9 * scale, mast_x + 9 * scale, 156 * scale + 9 * scale),
        fill=(61, 183, 240),
    )
    flag = [
        (1218 * scale, 168 * scale),
        (1348 * scale, 232 * scale),
        (1218 * scale, 296 * scale),
        (1248 * scale, 232 * scale),
    ]
    draw.polygon(flag, fill=(45, 168, 224))
    draw.arc((1350 * scale, 196 * scale, 1386 * scale, 268 * scale), start=300, end=60, fill=(61, 183, 240), width=8 * scale)
    draw.arc((1364 * scale, 180 * scale, 1416 * scale, 284 * scale), start=300, end=60, fill=(61, 183, 240), width=8 * scale)

    return image.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS)


def main() -> None:
    image = render()
    if image.size != (WIDTH, HEIGHT):
        raise SystemExit(f"Expected {WIDTH}x{HEIGHT}, got {image.size}")
    for path in OUTPUTS:
        path.parent.mkdir(parents=True, exist_ok=True)
        image.save(path, format="PNG", optimize=True)
        print(f"wrote {path} {image.size[0]}x{image.size[1]}")


if __name__ == "__main__":
    main()

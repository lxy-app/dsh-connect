#!/usr/bin/env python3
"""Validate the curated avatar PNGs and rebuild the manifest and contact sheet.

The 24 checked-in PNGs are the canonical AI-assisted artwork. This maintenance
script does not synthesize images: it enforces the pack's size and image
constraints, then regenerates metadata and the review contact sheet.
"""

from __future__ import annotations

import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SIZE = 256
MAX_AVATAR_BYTES = 40 * 1024
OUTPUT_DIR = Path(__file__).resolve().parent.parent / "assets" / "expert-avatars" / "v1"
CONTACT_SHEET = "contact-sheet.png"
THEMES = (
    "engineering",
    "product",
    "design",
    "data",
    "architecture",
    "quality",
    "research",
    "operations",
    "security",
    "writing",
    "support",
    "leadership",
)
GENDERS = ("male", "female")


def default_font(size: int) -> ImageFont.ImageFont:
    for candidate in (
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        try:
            return ImageFont.truetype(candidate, size=size)
        except OSError:
            pass
    return ImageFont.load_default(size=size)


def verify_avatar(path: Path) -> None:
    data = path.read_bytes()
    if not data:
        raise RuntimeError(f"{path.name} is empty")
    if len(data) > MAX_AVATAR_BYTES:
        raise RuntimeError(f"{path.name} is {len(data)} bytes; limit is {MAX_AVATAR_BYTES}")
    with Image.open(path) as image:
        if image.format != "PNG":
            raise RuntimeError(f"{path.name} is not a PNG")
        if image.size != (SIZE, SIZE):
            raise RuntimeError(f"{path.name} is {image.size}; expected {(SIZE, SIZE)}")
        if image.mode not in {"RGB", "RGBA"}:
            raise RuntimeError(f"{path.name} uses unsupported mode {image.mode}")
        image.load()


def render_contact_sheet(assets: list[dict[str, str]]) -> Image.Image:
    columns, rows = 6, 4
    cell_width, cell_height = 204, 236
    margin, header = 28, 82
    width = margin * 2 + columns * cell_width
    height = header + rows * cell_height + margin
    sheet = Image.new("RGB", (width, height), "#17181C")
    draw = ImageDraw.Draw(sheet)
    title_font = default_font(24)
    label_font = default_font(15)
    small_font = default_font(12)
    draw.text((margin, 24), "Core professional / builtin v1", font=title_font, fill="#F2F3F7")
    draw.text(
        (margin, 55),
        "AI-assisted light-realistic 3D portrait pack",
        font=small_font,
        fill="#9295A1",
    )

    for index, asset in enumerate(assets):
        column, row = index % columns, index // columns
        x = margin + column * cell_width
        y = header + row * cell_height
        draw.rounded_rectangle(
            (x + 4, y, x + cell_width - 8, y + cell_height - 8),
            radius=14,
            fill="#222328",
        )
        with Image.open(OUTPUT_DIR / asset["file"]) as image:
            thumbnail = image.convert("RGB").resize((164, 164), Image.Resampling.LANCZOS)
        sheet.paste(thumbnail, (x + 14, y + 12))
        draw.text(
            (x + cell_width / 2 - 2, y + 184),
            asset["theme"],
            font=label_font,
            fill="#F2F3F7",
            anchor="mt",
        )
        draw.text(
            (x + cell_width / 2 - 2, y + 205),
            asset["genderPresentation"],
            font=small_font,
            fill="#9295A1",
            anchor="mt",
        )
    return sheet


def main() -> None:
    expected_files = {
        *(f"{theme}-{gender}.png" for theme in THEMES for gender in GENDERS),
        "manifest.json",
        CONTACT_SHEET,
    }
    actual_files = {entry.name for entry in OUTPUT_DIR.iterdir() if entry.is_file()}
    if actual_files != expected_files:
        missing = sorted(expected_files - actual_files)
        extra = sorted(actual_files - expected_files)
        raise RuntimeError(f"Avatar pack file set is invalid; missing={missing}, extra={extra}")

    assets: list[dict[str, str]] = []
    for theme in THEMES:
        for gender in GENDERS:
            filename = f"{theme}-{gender}.png"
            path = OUTPUT_DIR / filename
            if path.is_symlink():
                raise RuntimeError(f"{filename} is a symlink")
            verify_avatar(path)
            assets.append({
                "assetId": f"builtin-v1-{theme}-{gender}",
                "theme": theme,
                "genderPresentation": gender,
                "file": filename,
            })

    manifest = {"schemaVersion": 1, "packId": "core-professional", "assets": assets}
    (OUTPUT_DIR / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    sheet = render_contact_sheet(assets)
    sheet.save(OUTPUT_DIR / CONTACT_SHEET, format="PNG", optimize=True, compress_level=9)

    maximum = max((OUTPUT_DIR / asset["file"]).stat().st_size for asset in assets)
    print(f"Verified {len(assets)} avatars plus manifest and contact sheet in {OUTPUT_DIR}")
    print(f"Largest avatar: {maximum} bytes ({maximum / 1024:.2f} KiB)")


if __name__ == "__main__":
    main()

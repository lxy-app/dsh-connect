#!/usr/bin/env python3
"""从产品应用图标生成桌面壳左上角的浅色 / 深色品牌标。

源图：apps/mobile/assets/images/icon.png（暖白底 #F4F6F8 + 炭黑鲲标 #232529）。
产物：src/renderer/assets/brand-light.png（原图标缩小版）与 brand-dark.png
（同一鲲标覆盖率，底色与标色互换：炭黑底 + 暖白标）。

用法：python3 scripts/build-brand-icons.py（需要 Pillow 与 numpy）。
"""

from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parents[1] / "mobile" / "assets" / "images" / "icon.png"
OUT = HERE.parent / "src" / "renderer" / "assets"
SIZE = 128
LIGHT_BACKGROUND = (244, 246, 248)
LIGHT_MARK = (35, 37, 41)


def main() -> None:
    icon = Image.open(SOURCE).convert("RGB").resize((SIZE, SIZE), Image.LANCZOS)
    OUT.mkdir(parents=True, exist_ok=True)
    icon.save(OUT / "brand-light.png", optimize=True)

    # icon = background * (1 - a) + mark * a，解出鲲标覆盖率 a 后在深色底上重绘。
    pixels = np.asarray(icon).astype(np.float32)
    background = np.asarray(LIGHT_BACKGROUND, dtype=np.float32)
    mark = np.asarray(LIGHT_MARK, dtype=np.float32)
    alpha = ((background - pixels) / (background - mark)).mean(axis=2).clip(0, 1)[..., None]
    dark = mark * (1 - alpha) + background * alpha
    Image.fromarray(dark.round().astype(np.uint8), "RGB").save(OUT / "brand-dark.png", optimize=True)

    for name in ("brand-light.png", "brand-dark.png"):
        path = OUT / name
        print(f"{path.relative_to(HERE.parent)}  {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()

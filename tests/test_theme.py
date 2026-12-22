"""Wallpaper theme-colour extraction (``dashboard/theme.py``).

Pure module tests, no HTTP: the route itself is covered in
``test_plugin_api.py``. Each test builds real PNG bytes in ``tmp_path`` with
Pillow (the one third-party dependency `theme.py` uses); when Pillow is
absent the image cases skip and the ``schemeColor`` / failure paths still run.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
PLUGIN_ROOT = TESTS_DIR.parent
sys.path.insert(0, str(PLUGIN_ROOT))

from dashboard import theme  # noqa: E402

HEX6 = re.compile(r"^#[0-9a-f]{6}$")


def _png(path: Path, *, left: tuple[int, int, int], right: tuple[int, int, int]) -> Path:
    from PIL import Image

    image = Image.new("RGB", (64, 64), left)
    for x in range(32, 64):
        for y in range(64):
            image.putpixel((x, y), right)
    image.save(path, "PNG")
    return path


def test_parse_color_accepts_hex_and_rgb_functions() -> None:
    assert theme.parse_color("#1a2b3c") == (26, 43, 60)
    assert theme.parse_color("#AABBCC") == (170, 187, 204)
    assert theme.parse_color("rgb(216, 185, 182)") == (216, 185, 182)
    assert theme.parse_color("rgba(10, 20, 30, 0.5)") == (10, 20, 30)
    assert theme.parse_color("nonsense") is None
    assert theme.parse_color(None) is None


def test_extract_from_image_finds_dominant_and_vibrant_accent(tmp_path: Path) -> None:
    pytest.importorskip("PIL")
    path = _png(tmp_path / "preview.png", left=(40, 90, 200), right=(200, 45, 60))
    result = theme.extract_from_image(str(path))
    assert result is not None
    assert result["ok"] is True
    assert result["source"] == "image"
    for key in ("dominant", "accent", "accentDark", "accentLight", "tint"):
        assert HEX6.match(result[key]) is not None, key
    assert 1 <= len(result["palette"]) <= 6
    for entry in result["palette"]:
        assert HEX6.match(entry) is not None
    # The accent is hue-normalised (red or blue, not a grey), and its dark/light
    # variants differ from the mid accent.
    assert result["accentDark"] != result["accent"]
    assert result["accentLight"] != result["accent"]


def test_extract_from_image_ignores_transparent_pixels(tmp_path: Path) -> None:
    pytest.importorskip("PIL")
    from PIL import Image

    image = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    for x in range(32):
        for y in range(16):
            image.putpixel((x, y), (30, 160, 90, 255))
    path = tmp_path / "alpha.png"
    image.save(path, "PNG")
    result = theme.extract_from_image(str(path))
    assert result is not None and result["ok"] is True
    # Solid pixels are green-dominant; transparent black must not win.
    r, g, b = (int(result["dominant"][i : i + 2], 16) for i in (1, 3, 5))
    assert g > r and g > b


def test_extract_from_image_returns_none_for_missing_or_broken_files(tmp_path: Path) -> None:
    assert theme.extract_from_image(str(tmp_path / "missing.png")) is None
    junk = tmp_path / "junk.png"
    junk.write_bytes(b"not an image at all")
    assert theme.extract_from_image(str(junk)) is None


def test_extract_for_item_falls_back_to_scheme_color() -> None:
    item = {"kind": "video", "preview": None, "path": "C:/nope/a.mp4", "schemeColor": "rgb(216, 185, 182)"}
    result = theme.extract_for_item(item)
    assert result["ok"] is True
    assert result["source"] == "schemeColor"
    assert HEX6.match(result["accent"]) is not None
    assert result["palette"] == [result["dominant"]]


def test_extract_for_item_prefers_preview_over_scheme_color(tmp_path: Path) -> None:
    pytest.importorskip("PIL")
    preview = _png(tmp_path / "preview.png", left=(200, 45, 60), right=(40, 90, 200))
    item = {"kind": "video", "preview": str(preview), "schemeColor": "rgb(216, 185, 182)"}
    result = theme.extract_for_item(item)
    assert result["source"] == "image"
    assert result["dominant"] != "#d8b9b6"


def test_extract_for_item_uses_image_path_when_an_image_has_no_preview(tmp_path: Path) -> None:
    pytest.importorskip("PIL")
    image = _png(tmp_path / "wallpaper.png", left=(200, 45, 60), right=(40, 90, 200))
    item = {"kind": "image", "preview": None, "path": str(image), "schemeColor": None}
    result = theme.extract_for_item(item)
    assert result["ok"] is True
    assert result["source"] == "image"


def test_extract_for_item_reports_when_nothing_is_usable(monkeypatch) -> None:
    item = {"kind": "video", "preview": None, "path": None, "schemeColor": None}
    assert theme.extract_for_item(item)["error"] == "NO_IMAGE"
    monkeypatch.setattr(theme, "Image", None)
    assert theme.extract_for_item(item)["error"] == "PIL_UNAVAILABLE"
    assert theme.extract_for_item(None)["error"] == "NO_WALLPAPER"

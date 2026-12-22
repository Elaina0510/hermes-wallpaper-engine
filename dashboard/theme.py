"""Wallpaper theme-colour extraction (``GET /theme``).

Reads a wallpaper's preview image (or, for image wallpapers, the image
itself) and derives the colours the desktop UI can wear:

``dominant``
    the largest colour cluster in the picture — the wallpaper's overall cast.
``accent``
    the most prominent *colourful* cluster (high saturation weighted by area),
    normalised to a mid lightness that works as a UI accent.
``accentDark`` / ``accentLight``
    the same hue re-pitched for dark / light surfaces, so a single extraction
    serves both modes. The host's own accent palette does the same thing.
``tint``
    a lower-saturation form of the accent for glass tinting.
``palette``
    the top clusters in descending area order (hex list), for diagnostics.

Pillow is the only third-party dependency. Hermes' bundled Python ships it;
when it is missing, or the picture cannot be decoded, the item's own
``schemeColor`` (from ``project.json``) is used as the fallback, and if that
is missing too the route reports ``ok: false`` instead of inventing a colour.

Everything here is pure (no file writes, no globals): ``plugin_api.py`` owns
the route, the scanner and the config store.
"""

from __future__ import annotations

import colorsys
import os
import re
from typing import Any, Optional

try:  # Pillow is present in Hermes' bundled Python; tolerate a bare interpreter.
    from PIL import Image
except Exception:  # pragma: no cover - exercised only on a Pillow-less install
    Image = None  # type: ignore[assignment]

# Sample size cap: 96x96 is 9216 pixels worst case — plenty for a colour
# histogram and cheap enough to run synchronously inside a request.
_SAMPLE_EDGE = 96

# Quantisation: 4 bits per channel (16 levels). Coarse enough that noise merges
# into one cluster, fine enough that two related colours stay apart.
_SHIFT = 4

# Accent selection floors.
_MIN_ACCENT_SAT = 0.18
_MIN_ACCENT_SHARE = 0.01
_MIN_DOMINANT_VALUE = 0.06

_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_RGB_RE = re.compile(
    r"^rgba?\(\s*([0-9.]+)\s*[, ]\s*([0-9.]+)\s*[, ]\s*([0-9.]+)", re.I
)


def _clamp(value: float, low: float, high: float) -> float:
    return low if value < low else high if value > high else value


def _to_hex(rgb: tuple[float, float, float]) -> str:
    r, g, b = (int(round(_clamp(channel, 0, 255))) for channel in rgb)
    return f"#{r:02x}{g:02x}{b:02x}"


def parse_color(value: Any) -> Optional[tuple[int, int, int]]:
    """Parse ``#rrggbb`` or ``rgb(...)`` / ``rgba(...)`` into 0–255 ints."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if _HEX_RE.match(text):
        return int(text[1:3], 16), int(text[3:5], 16), int(text[5:7], 16)
    match = _RGB_RE.match(text)
    if match:
        parts = [int(round(_clamp(float(part), 0, 255))) for part in match.groups()[:3]]
        return parts[0], parts[1], parts[2]
    return None


def _hls(rgb: tuple[int, int, int]) -> tuple[float, float, float]:
    h, l, s = colorsys.rgb_to_hls(rgb[0] / 255.0, rgb[1] / 255.0, rgb[2] / 255.0)
    return h, l, s


def _from_hls(h: float, l: float, s: float) -> tuple[int, int, int]:
    r, g, b = colorsys.hls_to_rgb(h, _clamp(l, 0, 1), _clamp(s, 0, 1))
    return int(round(r * 255)), int(round(g * 255)), int(round(b * 255))


def _normalize_accent(
    rgb: tuple[int, int, int],
) -> tuple[str, str, str, str]:
    """Return ``(accent, accentDark, accentLight, tint)`` hexes for one colour."""
    hue, _l, sat = _hls(rgb)
    sat = _clamp(sat, 0.45, 0.85)
    accent = _to_hex(_from_hls(hue, _clamp(_l, 0.50, 0.66), sat))
    accent_dark = _to_hex(_from_hls(hue, _clamp(_l, 0.64, 0.78), sat))
    accent_light = _to_hex(_from_hls(hue, _clamp(_l, 0.36, 0.50), sat))
    tint = _to_hex(_from_hls(hue, 0.46, _clamp(sat * 0.6, 0.25, 0.45)))
    return accent, accent_dark, accent_light, tint


def _sample_pixels(image: Any) -> list[tuple[int, int, int, int]]:
    """Resize + flatten to RGBA tuples (r, g, b, a) the histogram can count."""
    try:
        rgb = image.convert("RGBA")
    except Exception:
        rgb = image
    width, height = rgb.size
    if width <= 0 or height <= 0:
        return []
    longest = max(width, height)
    if longest > _SAMPLE_EDGE:
        scale = _SAMPLE_EDGE / float(longest)
        resample = getattr(getattr(Image, "Resampling", Image), "BILINEAR", 2)
        rgb = rgb.resize(
            (max(1, int(round(width * scale))), max(1, int(round(height * scale)))),
            resample,
        )
    getter = getattr(rgb, "get_flattened_data", None) or rgb.getdata
    return list(getter())


def _buckets(pixels: list[tuple[int, int, int, int]]) -> list[dict[str, Any]]:
    """Quantised colour clusters with their pixel shares, largest first."""
    totals: dict[tuple[int, int, int], list[int]] = {}
    counted = 0
    for r, g, b, a in pixels:
        if a < 128:
            continue
        counted += 1
        key = (r >> _SHIFT, g >> _SHIFT, b >> _SHIFT)
        slot = totals.get(key)
        if slot is None:
            totals[key] = [r, g, b, 1]
        else:
            slot[0] += r
            slot[1] += g
            slot[2] += b
            slot[3] += 1
    if counted == 0:
        return []
    clusters = []
    for r, g, b, count in totals.values():
        cl = (r / count, g / count, b / count)
        clusters.append(
            {
                "rgb": cl,
                "count": count,
                "share": count / float(counted),
                "sat": colorsys.rgb_to_hsv(*(c / 255.0 for c in cl))[1],
                "value": max(cl) / 255.0,
            }
        )
    clusters.sort(key=lambda item: item["count"], reverse=True)
    return clusters


def extract_from_image(path: str) -> Optional[dict[str, Any]]:
    """Derive the palette from one image file, or ``None`` when unreadable."""
    if Image is None or not path or not os.path.isfile(path):
        return None
    try:
        with Image.open(path) as image:
            pixels = _sample_pixels(image)
    except Exception:
        return None
    clusters = _buckets(pixels)
    if not clusters:
        return None

    dominant_cluster = clusters[0]
    for cluster in clusters:
        if cluster["value"] >= _MIN_DOMINANT_VALUE:
            dominant_cluster = cluster
            break

    accent_cluster = None
    best_score = 0.0
    for cluster in clusters:
        if cluster["share"] < _MIN_ACCENT_SHARE:
            continue
        if cluster["sat"] < _MIN_ACCENT_SAT:
            continue
        if cluster["value"] < 0.15 or cluster["value"] > 0.97:
            continue
        score = cluster["count"] * cluster["sat"]
        if score > best_score:
            best_score = score
            accent_cluster = cluster
    if accent_cluster is None:
        accent_cluster = dominant_cluster

    accent_rgb = (
        int(round(accent_cluster["rgb"][0])),
        int(round(accent_cluster["rgb"][1])),
        int(round(accent_cluster["rgb"][2])),
    )
    accent, accent_dark, accent_light, tint = _normalize_accent(accent_rgb)
    dominant_rgb = (
        int(round(dominant_cluster["rgb"][0])),
        int(round(dominant_cluster["rgb"][1])),
        int(round(dominant_cluster["rgb"][2])),
    )

    return {
        "ok": True,
        "source": "image",
        "dominant": _to_hex((dominant_rgb[0], dominant_rgb[1], dominant_rgb[2])),
        "accent": accent,
        "accentDark": accent_dark,
        "accentLight": accent_light,
        "tint": tint,
        "palette": [
            _to_hex(
                (
                    float(cluster["rgb"][0]),
                    float(cluster["rgb"][1]),
                    float(cluster["rgb"][2]),
                )
            )
            for cluster in clusters[:6]
        ],
    }


def _scheme_fallback(item: dict[str, Any]) -> Optional[dict[str, Any]]:
    rgb = parse_color(item.get("schemeColor"))
    if rgb is None:
        return None
    accent, accent_dark, accent_light, tint = _normalize_accent(rgb)
    return {
        "ok": True,
        "source": "schemeColor",
        "dominant": _to_hex((rgb[0], rgb[1], rgb[2])),
        "accent": accent,
        "accentDark": accent_dark,
        "accentLight": accent_light,
        "tint": tint,
        "palette": [_to_hex((rgb[0], rgb[1], rgb[2]))],
    }


def extract_for_item(item: Any) -> dict[str, Any]:
    """Full pipeline for one ``WallpaperItem``: preview → image → schemeColor."""
    if not isinstance(item, dict):
        return {"ok": False, "error": "NO_WALLPAPER"}
    candidates: list[str] = []
    preview = item.get("preview")
    if isinstance(preview, str) and preview:
        candidates.append(preview)
    if item.get("kind") == "image" and isinstance(item.get("path"), str):
        candidates.append(item["path"])
    for path in candidates:
        result = extract_from_image(path)
        if result is not None:
            return result
    fallback = _scheme_fallback(item)
    if fallback is not None:
        return fallback
    reason = "PIL_UNAVAILABLE" if Image is None else "NO_IMAGE"
    return {"ok": False, "error": reason}

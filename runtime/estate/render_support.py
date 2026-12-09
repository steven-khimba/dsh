"""Shared validation, font and image helpers for the estate renderer."""

from __future__ import annotations

import logging
import re
import unicodedata
from functools import cache
from pathlib import Path
from typing import Any

from fontTools.ttLib import TTFont
from PIL import Image, ImageColor, ImageDraw, ImageFont, ImageOps
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont as ReportLabTTFont

MM_TO_PT = 72 / 25.4
PX_TO_PT = 72 / 96
MAX_RENDER_PIXELS = 30_000_000
EDITORIAL_COVER_LOGO_BASE_WIDTH_PT = 153
EDITORIAL_LOGO_MAX_WIDTH_PT = 175

logger = logging.getLogger(__name__)


class PreviewBudgetError(ValueError):
    """The generated previews cannot fit in the remaining campaign budget."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def safe_colour(value: Any, field: str) -> str:
    require(isinstance(value, str) and re.fullmatch(r"#[0-9A-Fa-f]{6}", value) is not None, f"Invalid colour for {field}")
    return value.upper()


def spec_colour(spec: dict[str, Any], field: str) -> str:
    return safe_colour(spec["colours"][field], f"colours.{field}")


def page_points(layout: dict[str, Any], field: str) -> tuple[float, float]:
    require(layout.get("unit") == "mm", f"{field} must use millimetres")
    width, height = float(layout["width"]), float(layout["height"])
    require(50 <= width <= 1000 and 50 <= height <= 1000, f"{field} dimensions are outside supported print limits")
    orientation = layout.get("orientation")
    require((orientation == "portrait" and height > width) or (orientation == "landscape" and width > height) or (orientation == "square" and abs(width - height) < 0.01), f"{field} orientation contradicts its dimensions")
    return width * MM_TO_PT, height * MM_TO_PT


def pixel_dimensions(layout: dict[str, Any], field: str) -> tuple[int, int]:
    require(layout.get("unit") == "px", f"{field} must use pixels")
    width, height = int(layout["width"]), int(layout["height"])
    require(320 <= width <= 4096 and 320 <= height <= 4096 and width * height <= MAX_RENDER_PIXELS, f"{field} dimensions are outside supported screen limits")
    orientation = layout.get("orientation")
    require((orientation == "portrait" and height > width) or (orientation == "landscape" and width > height) or (orientation == "square" and width == height), f"{field} orientation contradicts its dimensions")
    return width, height


def luminance(rgb: tuple[int, int, int]) -> float:
    values = []
    for value in rgb:
        channel = value / 255
        values.append(channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4)
    return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]


def contrast(left: tuple[int, int, int], right: tuple[int, int, int]) -> float:
    first, second = luminance(left), luminance(right)
    return (max(first, second) + 0.05) / (min(first, second) + 0.05)


def validate_social_overlay(spec: dict[str, Any]) -> str:
    primary = ImageColor.getrgb(spec_colour(spec, "primary"))
    alpha = float(spec["imagery"]["overlayOpacity"])
    composites = []
    for background in ((0, 0, 0), (255, 255, 255)):
        composites.append(tuple(round(alpha * primary[index] + (1 - alpha) * background[index]) for index in range(3)))
    candidates = {
        "white": min(contrast(pixel, (255, 255, 255)) for pixel in composites),
        "black": min(contrast(pixel, (0, 0, 0)) for pixel in composites),
    }
    selected = max(candidates, key=candidates.get)
    require(
        candidates[selected] >= 3,
        "Social overlay contrast is unsafe across light and dark property photos; increase imagery.overlayOpacity or choose a darker or lighter primary colour",
    )
    return selected


def validate_spec(spec: dict[str, Any]) -> None:
    require(spec.get("schemaVersion") == 1, "Unsupported brand specification version")
    for key in ("primary", "secondary", "accent", "background", "text", "muted"):
        spec_colour(spec, key)
    margins = spec["spacing"]["pageMarginsMm"]
    require(isinstance(margins, list) and len(margins) == 4 and all(5 <= float(value) <= 50 for value in margins), "Invalid page margins")
    require(1 <= int(spec["spacing"]["gridColumns"]) <= 16, "Unsupported grid column count")
    require(0 <= float(spec["spacing"]["gutterMm"]) <= 30, "Unsupported grid gutter")
    for section in ("sales", "lettings"):
        require(section in spec["layouts"], f"Missing {section} layout set")
        layouts = spec["layouts"][section]
        page_points(layouts["brochure"], f"layouts.{section}.brochure")
        brochure = layouts["brochure"]
        template = brochure.get("template")
        require(template in (None, "editorial-a4"), "Unknown brochure template")
        if template == "editorial-a4":
            require(
                (brochure["unit"], brochure["orientation"], brochure["width"], brochure["height"])
                == ("mm", "portrait", 210, 297),
                "The Editorial A4 brochure template requires 210 x 297 mm portrait",
            )
            if spec["logos"]["primaryAssetId"] is not None:
                placement = spec["logos"]["placement"]
                require(
                    placement.startswith("top-"),
                    "The Editorial A4 masthead supports only top-left, top-centre or top-right logo placement",
                )
                logo_width = max(EDITORIAL_COVER_LOGO_BASE_WIDTH_PT, float(spec["logos"]["minimumWidthPx"]) * PX_TO_PT)
                require(
                    logo_width <= EDITORIAL_LOGO_MAX_WIDTH_PT,
                    "The approved logo minimum width is too large for the Editorial A4 masthead",
                )
        page_points(layouts["windowCard"], f"layouts.{section}.windowCard")
        pixel_dimensions(layouts["socialSquare"], f"layouts.{section}.socialSquare")
        pixel_dimensions(layouts["socialPortrait"], f"layouts.{section}.socialPortrait")
    require(spec["imagery"]["crop"] in {"centre", "top", "bottom", "left", "right"}, "Unsupported image crop mode")
    require(0 <= int(spec["imagery"]["cornerRadiusPx"]) <= 100, "Unsupported image corner radius")
    require(0 <= float(spec["imagery"]["overlayOpacity"]) <= 0.9, "Unsupported overlay opacity")
    validate_social_overlay(spec)


# Font files are immutable within a job, so name/family/weight parsing is
# cached by path for the process lifetime (deterministic, never invalidated).
@cache
def font_names(path: Path) -> frozenset[str]:
    font: TTFont | None = None
    try:
        font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
        return frozenset(record.toUnicode().strip().lower() for record in font["name"].names if record.nameID in {1, 4, 6})
    except Exception as error:
        logger.warning("Could not read font names from %s: %s", path, error)
        return frozenset()
    finally:
        if font is not None:
            font.close()


@cache
def font_family_name(path: Path) -> str:
    font: TTFont | None = None
    try:
        font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
        families = [record.toUnicode().strip() for record in font["name"].names if record.nameID == 1 and record.toUnicode().strip()]
        return families[0] if families else path.stem
    except Exception as error:
        logger.warning("Could not read font family from %s: %s", path, error)
        return path.stem
    finally:
        if font is not None:
            font.close()


@cache
def font_weight(path: Path) -> int:
    font: TTFont | None = None
    try:
        font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
        weight = int(font["OS/2"].usWeightClass) if "OS/2" in font else 400
        return max(100, min(900, round(weight / 100) * 100))
    except Exception as error:
        logger.warning("Could not read font weight from %s: %s", path, error)
        return 400
    finally:
        if font is not None:
            font.close()


LIBERATION_SANS = [
    Path("/usr/share/fonts/truetype") / directory / filename
    for directory in ("liberation2", "liberation")
    for filename in ("LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf")
]

SYSTEM_FONTS = {
    "arial": [
        *LIBERATION_SANS,
        Path("/System/Library/Fonts/Supplemental/Arial.ttf"),
        Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
    ],
    "liberation sans": LIBERATION_SANS,
    "dejavu sans": [Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),Path("/System/Library/Fonts/Supplemental/Verdana.ttf"),Path("/System/Library/Fonts/Supplemental/Verdana Bold.ttf")],
    "sans-serif": [Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),Path("/System/Library/Fonts/Supplemental/Arial.ttf"),Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf")],
    "serif": [Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"),Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"),Path("/System/Library/Fonts/Supplemental/Georgia.ttf"),Path("/System/Library/Fonts/Supplemental/Georgia Bold.ttf")],
}


def system_font(family: str, requested_weight: int) -> Path | None:
    available = [path for path in SYSTEM_FONTS.get(family, []) if path.exists()]
    return min(available, key=lambda path: abs(font_weight(path) - requested_weight)) if available else None


class Fonts:
    def __init__(self, spec: dict[str, Any], manifest: dict[str, Any], warnings: list[str]):
        self.spec = spec
        self.manifest = manifest
        self.warnings = warnings
        self.paths: dict[str, Path] = {}
        self.pdf_names: dict[str, str] = {}
        self.word_names: dict[str, str] = {}
        for role in ("heading", "body"):
            style = spec["typography"][role]
            candidates = [style["family"], *style["fallbacks"]]
            requested_weight = int(style["weight"])
            selected = self._find(candidates, requested_weight)
            if selected is None:
                selected = system_font("sans-serif", requested_weight)
                require(selected is not None, "No supported fallback font is installed")
                warnings.append(f"Font '{style['family']}' and its configured fallbacks are unavailable; '{font_family_name(selected)}' was used.")
            elif candidates[0].lower() not in font_names(selected):
                warnings.append(f"Font '{style['family']}' is unavailable; configured fallback '{self._family(selected)}' was used.")
            selected_weight = font_weight(selected)
            if selected_weight != requested_weight:
                warnings.append(f"Font '{self._family(selected)}' does not provide weight {requested_weight}; nearest available weight {selected_weight} was used.")
            self.paths[role] = selected
            self.word_names[role] = font_family_name(selected)
            registered = f"Estate{role.title()}"
            try:
                pdfmetrics.registerFont(ReportLabTTFont(registered, str(selected)))
                self.pdf_names[role] = registered
            except Exception as error:
                raise ValueError(f"Configured {role} font cannot be embedded in PDF: {error}") from error

    def _find(self, families: list[str], requested_weight: int) -> Path | None:
        font_assets = [(Path(item["path"]), item.get("contentType")) for item in self.manifest.get("assets", []) if item.get("kind") == "font" and item.get("contentType") in {"font/ttf", "font/otf", "font/woff", "font/woff2"}]
        for family in families:
            low = family.lower()
            matches = [(path,content_type) for path,content_type in font_assets if low in font_names(path)]
            if matches:
                path,content_type=min(matches,key=lambda item:abs(font_weight(item[0])-requested_weight))
                if content_type not in {"font/woff", "font/woff2"}:return path
                # Pillow and ReportLab require an SFNT font. FontTools safely
                # decompresses WOFF/WOFF2 inside the job-private directory.
                converted = path.with_name(f".{path.name}.derived.ttf")
                font = TTFont(str(path), recalcBBoxes=False, recalcTimestamp=False)
                try:
                    font.flavor = None;font.save(converted)
                finally:
                    font.close()
                return converted
            if system := system_font(low,requested_weight):return system
        return None

    @staticmethod
    def _family(path: Path) -> str:
        return font_family_name(path)

    def pil(self, role: str, size: int) -> ImageFont.FreeTypeFont:
        return ImageFont.truetype(str(self.paths[role]), size)

    def pdf(self, role: str) -> str:
        return self.pdf_names[role]

    def word(self, role: str) -> str:
        return self.word_names[role]


def ordered_photos(payload: dict[str, Any], manifest: dict[str, Any]) -> list[dict[str, Any]]:
    photos = [item for item in manifest.get("assets", []) if item.get("kind") == "photo" and item.get("contentType") in {"image/jpeg", "image/png"}]
    order = payload.get("photoOrder")
    if not order:
        return photos
    require(isinstance(order, list) and len(order) == len(set(order)), "photoOrder must contain unique asset IDs")
    by_id = {item["id"]: item for item in photos}
    unknown = [value for value in order if value not in by_id]
    require(not unknown, "photoOrder references an unavailable photo")
    return [by_id[value] for value in order] + [item for item in photos if item["id"] not in order]


def brochure_photo_order(payload: dict[str, Any], photos: list[dict[str, Any]]) -> list[str] | None:
    order = payload.get("brochurePhotoOrder")
    if order is None:
        require(payload.get("brochurePhotoSelectionStrict") is not True, "Strict brochure photo selection requires brochurePhotoOrder")
        return None
    require(
        isinstance(order, list) and all(isinstance(value, str) for value in order),
        "brochurePhotoOrder must be a list of asset IDs",
    )
    require(len(order) == len(set(order)), "brochurePhotoOrder must contain unique asset IDs")
    unknown = [value for value in order if value not in {item["id"] for item in photos}]
    require(not unknown, "brochurePhotoOrder references an unavailable photo")
    return order


def brochure_photos(payload: dict[str, Any], manifest: dict[str, Any]) -> list[dict[str, Any]]:
    photos = ordered_photos(payload, manifest)
    order = brochure_photo_order(payload, photos)
    if order is None:
        return photos
    by_id = {item["id"]: item for item in photos}
    if payload.get("brochurePhotoSelectionStrict") is True:
        return [by_id[value] for value in order]
    selected = set(order)
    return [by_id[value] for value in order] + [item for item in photos if item["id"] not in selected]


def brochure_photo_labels(payload: dict[str, Any], photos: list[dict[str, Any]]) -> dict[str, str]:
    labels = payload.get("brochurePhotoLabels")
    if labels is None:
        return {}
    require(isinstance(labels, dict), "brochurePhotoLabels must map asset IDs to labels")
    available = {item["id"] for item in photos}
    result: dict[str, str] = {}
    for asset_id, value in labels.items():
        require(isinstance(asset_id, str) and asset_id in available, "brochurePhotoLabels references an unavailable brochure photo")
        require(isinstance(value, str), "brochurePhotoLabels values must be text")
        require(value == value.strip() and len(value) <= 180, "Brochure photo labels must be trimmed and no longer than 180 characters")
        require(not any(unicodedata.category(character) in {"Cc", "Cf"} for character in value), "Brochure photo labels must not contain control characters")
        if value:
            result[asset_id] = value
    return result


def campaign_photos(payload: dict[str, Any], manifest: dict[str, Any]) -> list[dict[str, Any]]:
    photos = ordered_photos(payload, manifest)
    gallery_order = brochure_photo_order(payload, photos)
    if gallery_order is None:
        return photos
    gallery_ids = set(gallery_order)
    return [item for item in photos if item["id"] not in gallery_ids]


def crop_box(payload: dict[str, Any], asset_id: str, image: Image.Image, target: tuple[int, int], default: str) -> tuple[int, int, int, int]:
    override = (payload.get("crops") or {}).get(asset_id)
    if override is not None and isinstance(override, str):
        require(override in {"centre", "top", "bottom", "left", "right"}, f"Crop focus for {asset_id} is invalid")
        default = override
        override = None
    if override is not None:
        require(isinstance(override, dict), f"Crop for {asset_id} is invalid")
        x, y = float(override.get("x", 0)), float(override.get("y", 0))
        width, height = float(override.get("width", override.get("w", 1))), float(override.get("height", override.get("h", 1)))
        require(0 <= x < 1 and 0 <= y < 1 and 0 < width <= 1 and 0 < height <= 1 and x + width <= 1.00001 and y + height <= 1.00001, f"Crop for {asset_id} is outside the image")
        return round(x * image.width), round(y * image.height), round((x + width) * image.width), round((y + height) * image.height)
    source_ratio, target_ratio = image.width / image.height, target[0] / target[1]
    if source_ratio > target_ratio:
        width = round(image.height * target_ratio)
        left = 0 if default == "left" else image.width - width if default == "right" else (image.width - width) // 2
        return left, 0, left + width, image.height
    height = round(image.width / target_ratio)
    top = 0 if default == "top" else image.height - height if default == "bottom" else (image.height - height) // 2
    return 0, top, image.width, top + height


def prepared_image(asset: dict[str, Any], payload: dict[str, Any], spec: dict[str, Any], size: tuple[int, int]) -> Image.Image:
    with Image.open(asset["path"]) as source:
        image = ImageOps.exif_transpose(source).convert("RGB")
        require(image.width * image.height <= 80_000_000, "Photograph dimensions exceed the rendering limit")
        image = image.crop(crop_box(payload, asset["id"], image, size, spec["imagery"]["crop"])).resize(size, Image.Resampling.LANCZOS)
    radius = int(spec["imagery"]["cornerRadiusPx"])
    if radius:
        mask = Image.new("L", size, 0); ImageDraw.Draw(mask).rounded_rectangle((0, 0, size[0] - 1, size[1] - 1), radius=min(radius, min(size)//4), fill=255)
        background = Image.new("RGB", size, spec_colour(spec, "background")); background.paste(image, mask=mask); image = background
    return image


def wrap(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, width: int, max_lines: int) -> list[str]:
    lines: list[str] = []; current = ""
    for word in text.split():
        candidate = f"{current} {word}".strip()
        if draw.textbbox((0, 0), candidate, font=font)[2] <= width:
            current = candidate
        else:
            if current: lines.append(current)
            current = word
            if len(lines) >= max_lines: break
    if current and len(lines) < max_lines: lines.append(current)
    require(sum(len(line.split()) for line in lines) >= len(text.split()), "Text does not fit the approved layout")
    return lines


def fitted_pil_lines(draw: ImageDraw.ImageDraw, text: str, fonts: Fonts, role: str, preferred_size: int, minimum_size: int, width: int, max_height: int, max_lines: int, label: str) -> tuple[ImageFont.FreeTypeFont, list[str], int]:
    for size in range(preferred_size,minimum_size-1,-1):
        font=fonts.pil(role,size)
        try:lines=wrap(draw,text,font,width,max_lines)
        except ValueError:continue
        leading=round(size*1.18)
        if len(lines)*leading<=max_height:return font,lines,leading
    raise ValueError(f"{label} does not fit the approved social layout even at {minimum_size}px; shorten it or revise the template")


def find_logo(spec: dict[str, Any], manifest: dict[str, Any]) -> dict[str, Any] | None:
    wanted = spec["logos"]["primaryAssetId"]
    if wanted is None:
        return None
    match = next((item for item in manifest.get("assets", []) if item.get("id") == wanted), None)
    require(match is not None, "Approved primary logo asset is unavailable")
    require(match.get("contentType") in {"image/png", "image/jpeg"}, "Approved primary logo must be a PNG or JPEG for deterministic rendering")
    return match


def load_logo(spec: dict[str, Any], manifest: dict[str, Any]) -> tuple[dict[str, Any], Image.Image] | None:
    logo = find_logo(spec, manifest)
    if not logo:
        return None
    with Image.open(logo["path"]) as source:
        mark = ImageOps.exif_transpose(source).convert("RGBA")
    return logo, mark


def boxes_overlap(left: tuple[int, int, int, int], right: tuple[int, int, int, int]) -> bool:
    return left[0] < right[2] and left[2] > right[0] and left[1] < right[3] and left[3] > right[1]


def paste_logo(
    image: Image.Image,
    spec: dict[str, Any],
    manifest: dict[str, Any],
    occupied: list[tuple[int, int, int, int]] | None = None,
) -> None:
    loaded = load_logo(spec, manifest)
    if not loaded:
        return
    _, mark = loaded
    minimum = int(spec["logos"]["minimumWidthPx"])
    target_width = max(minimum, image.width // 7)
    require(target_width <= image.width * 0.4, "Logo minimum width does not fit the approved layout")
    mark.thumbnail((target_width, image.height // 6), Image.Resampling.LANCZOS)
    clear = round(mark.width * float(spec["logos"]["clearSpaceRatio"]))
    placement = spec["logos"]["placement"]
    x = clear if placement.endswith("left") else image.width - mark.width - clear if placement.endswith("right") else (image.width - mark.width) // 2
    y = clear if placement.startswith("top") else image.height - mark.height - clear
    require(x >= 0 and y >= 0, "Logo clear space does not fit the approved layout")
    box = (x, y, x + mark.width, y + mark.height)
    require(not any(boxes_overlap(box, other) for other in occupied or []), "Approved logo overlaps another social layout element")
    image.paste(mark, (x, y), mark)




#!/usr/bin/env python3
"""Strict deterministic estate campaign renderer.

This module treats an approved brand specification as data. It never executes
uploaded code and it rejects layout values that cannot be represented safely.
"""

from __future__ import annotations

import argparse
import html
import io
import json
import math
import re
import sys
import unicodedata
from contextlib import closing
from pathlib import Path
from typing import Any

import pypdfium2 as pdfium
from docx import Document
from docx.enum.section import WD_ORIENT
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Mm, Pt, RGBColor
from editorial import EditorialBrochure
from fontTools.ttLib import TTFont
from PIL import Image, ImageColor, ImageDraw, ImageFont, ImageOps
from reportlab.lib.colors import HexColor
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont as ReportLabTTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import Paragraph

ROOT = Path(__file__).resolve().parent
BER_MANIFEST = ROOT / "ber-artwork.json"
MM_TO_PT = 72 / 25.4
PX_TO_PT = 72 / 96
MAX_RENDER_PIXELS = 30_000_000
MAX_PDF_PREVIEW_PIXELS = 4_000_000
MAX_EDITORIAL_FLOOR_PLAN_PAGES = 24
MAX_GENERATED_OUTPUT_BYTES = 20 * 1024 * 1024
EDITORIAL_OUTPUT_TARGET_BYTES = MAX_GENERATED_OUTPUT_BYTES - 64 * 1024
EDITORIAL_LARGE_PACK_PHOTO_SCALE = 1.25
EDITORIAL_LARGE_PACK_PHOTO_QUALITY = 72
EDITORIAL_LOGO_BASE_WIDTH_PT = 106
EDITORIAL_COVER_LOGO_BASE_WIDTH_PT = 153
EDITORIAL_LOGO_MAX_WIDTH_PT = 175


class PreviewBudgetError(ValueError):
    """The generated previews cannot fit in the remaining campaign budget."""


def load_json(path: str | Path) -> Any:
    with Path(path).open("r", encoding="utf-8") as handle:
        return json.load(handle)


def dump_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, ensure_ascii=True, indent=2), encoding="utf-8")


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


def font_names(path: Path) -> set[str]:
    try:
        font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
        names = {record.toUnicode().strip().lower() for record in font["name"].names if record.nameID in {1, 4, 6}}
        font.close()
        return names
    except Exception:
        return set()


def font_family_name(path: Path) -> str:
    try:
        font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
        families = [record.toUnicode().strip() for record in font["name"].names if record.nameID == 1 and record.toUnicode().strip()]
        font.close()
        if families:
            return families[0]
    except Exception:
        return path.stem
    return path.stem


def font_weight(path: Path) -> int:
    try:
        font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
        weight = int(font["OS/2"].usWeightClass) if "OS/2" in font else 400
        font.close()
        return max(100, min(900, round(weight / 100) * 100))
    except Exception:
        return 400


SYSTEM_FONTS = {
    "arial": [Path("/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf"),Path("/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf"),Path("/System/Library/Fonts/Supplemental/Arial.ttf"),Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf")],
    "liberation sans": [Path("/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf"),Path("/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf")],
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
                font = TTFont(str(path), recalcBBoxes=False, recalcTimestamp=False);font.flavor = None;font.save(converted);font.close()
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


def boxes_overlap(left: tuple[int, int, int, int], right: tuple[int, int, int, int]) -> bool:
    return left[0] < right[2] and left[2] > right[0] and left[1] < right[3] and left[3] > right[1]


def paste_logo(
    image: Image.Image,
    spec: dict[str, Any],
    manifest: dict[str, Any],
    occupied: list[tuple[int, int, int, int]] | None = None,
) -> None:
    logo = find_logo(spec, manifest)
    if not logo:
        return
    with Image.open(logo["path"]) as source:
        mark = ImageOps.exif_transpose(source).convert("RGBA")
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


def property_facts(payload: dict[str, Any]) -> dict[str, Any]:
    prop = payload.get("property", {})
    facts = prop.get("facts", {})
    result: dict[str, Any] = {}
    category = prop.get("category")
    require(category is None or (isinstance(category, str) and category in CATEGORY_HEADINGS), "Property category is invalid")
    require("isAuction" not in prop or isinstance(prop.get("isAuction"), bool), "Property auction status must be true or false")
    require(prop.get("isAuction") is not True or prop.get("marketingType") == "sale", "Only a property for sale can be marked for auction")
    if prop.get("factsStatus") == "confirmed" and isinstance(facts, dict):
        for key, value in facts.items():
            if not isinstance(value, dict) or "status" not in value or value.get("status") == "confirmed":
                result[key] = value.get("value") if isinstance(value, dict) and "value" in value else value
    for key in ("address", "price", "priceQualifier", "bedrooms", "bathrooms"):
        if key in prop and key not in result:
            result[key] = prop[key]
    result["category"] = category
    result["isAuction"] = prop.get("isAuction") is True
    if prop.get("marketingType") in {"sale", "letting"}:
        result["transactionType"] = prop["marketingType"]
    if result.get("transactionType") == "letting" and result.get("rent") is None and result.get("price") is not None:
        result["rent"] = result["price"]
    ber = result.get("ber") if isinstance(result.get("ber"), dict) else {}
    aliases = {
        "rating": ("berRating", "ber.rating"), "number": ("berNumber", "ber.number"),
        "epi": ("berEpi", "ber.epi"), "issueDate": ("berIssueDate", "ber.issueDate"),
        "exempt": ("berExempt", "ber.exempt"), "exemptionReason": ("berExemptionReason", "ber.exemptionReason"),
    }
    for field, keys in aliases.items():
        for key in keys:
            if key in result and field not in ber:
                ber[field] = result[key]
                break
    if ber:
        result["ber"] = ber
    return result


def accommodation_rows(facts: dict[str, Any]) -> list[tuple[str, str, str]]:
    rooms: dict[str, dict[str, str]] = {}
    for key, value in facts.items():
        match = re.fullmatch(r"accommodation\.(.+)\.(dimensions|description)", key)
        if not match or not isinstance(value, str) or not value.strip():
            continue
        room, column = match.groups()
        if room := room.strip():
            rooms.setdefault(room, {})[column] = value.strip()
    return [(room, values.get("dimensions", ""), values.get("description", "")) for room, values in rooms.items()]


def display_price(facts: dict[str, Any]) -> str:
    value=facts.get("rent") if facts.get("rent") is not None else facts.get("price")
    if value is None:return "Price on application"
    amount = f"€{value:,.0f}" if isinstance(value, (int, float)) and not isinstance(value, bool) else str(value)
    qualifier=str(facts.get("priceQualifier") or "").strip()
    if qualifier:amount=f"{qualifier} {amount}"
    period=str(facts.get("rentPeriod") or "").strip()
    letting=facts.get("transactionType")=="letting"
    if period and (facts.get("rent") is not None or letting):
        amount=f"{amount} per {period}" if not period.lower().startswith(("per ", "/")) else f"{amount} {period}"
    return amount


def layout_set(spec: dict[str, Any], facts: dict[str, Any]) -> dict[str, Any]:
    return spec["layouts"]["lettings" if facts.get("transactionType") == "letting" else "sales"]


CATEGORY_HEADINGS = {
    "residential": "Residential", "new_homes": "New homes", "commercial": "Commercial",
    "farm": "Farm", "stud_farm": "Stud farm", "development_land": "Development land",
}


def category_heading(facts: dict[str, Any]) -> str:
    heading = CATEGORY_HEADINGS.get(facts.get("category"), "Property")
    return f"{heading} letting" if facts.get("transactionType") == "letting" else heading


def transaction_method(facts: dict[str, Any]) -> str:
    if facts.get("isAuction") is True:
        return "For auction"
    return "To let" if facts.get("transactionType") == "letting" else "For sale"


def ber_artwork(ber: dict[str, Any]) -> Path | None:
    if not isinstance(ber, dict) or ber.get("exempt") is True:
        return None
    issue = ber.get("issueDate")
    rating = str(ber.get("rating", "")).upper()
    if not issue or not rating:
        return None
    require(isinstance(issue, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", issue) is not None, "BER issue date must use YYYY-MM-DD")
    manifest = load_json(BER_MANIFEST)
    if issue >= manifest["scales"]["new"]["issuedOnOrAfter"]:
        scale = manifest["scales"]["new"]
    elif issue <= manifest["scales"]["old"]["issuedOnOrBefore"]:
        scale = manifest["scales"]["old"]
    else:
        raise ValueError("BER issue date does not select a published scale")
    record = scale["ratings"].get(rating)
    require(record is not None, "BER rating is invalid for its certificate issue date")
    path = ROOT / record["path"]
    require(path.exists(), "Official BER artwork is unavailable")
    return path


def ber_lines(ber: dict[str, Any]) -> list[str]:
    if ber.get("exempt") is True:
        reason = str(ber.get("exemptionReason", "")).strip()
        return [f"BER exempt: {reason}" if reason else "BER exemption details pending"]
    return [
        f"BER: {ber.get('rating', 'Pending')}",
        f"BER number: {ber.get('number', 'Pending')}",
        f"EPI: {ber.get('epi', 'Pending')} kWh/m2/yr",
    ]


def image_reader(image: Image.Image, quality: int = 90) -> ImageReader:
    buffer = io.BytesIO(); image.convert("RGB").save(buffer, "JPEG", quality=quality, optimize=True); buffer.seek(0)
    return ImageReader(buffer)


def draw_pdf_logo(pdf: canvas.Canvas, width: float, height: float, spec: dict[str, Any], manifest: dict[str, Any]) -> None:
    logo = find_logo(spec, manifest)
    if not logo:
        return
    with Image.open(logo["path"]) as source:
        mark = ImageOps.exif_transpose(source).convert("RGBA")
        ratio = mark.width / mark.height
    target_width = max(float(spec["logos"]["minimumWidthPx"]) * PX_TO_PT, width * 0.13)
    require(target_width <= width * 0.4, "Logo minimum width does not fit the print layout")
    target_height = target_width / ratio
    clear = target_width * float(spec["logos"]["clearSpaceRatio"])
    place = spec["logos"]["placement"]
    x = clear if place.endswith("left") else width - target_width - clear if place.endswith("right") else (width - target_width) / 2
    y = height - target_height - clear if place.startswith("top") else clear
    require(x >= 0 and y >= 0, "Logo clear space does not fit the print layout")
    pdf.drawImage(str(logo["path"]), x, y, target_width, target_height, preserveAspectRatio=True, mask="auto")


def draw_pdf_paragraph(pdf: canvas.Canvas, text: str, x: float, top: float, width: float, max_height: float, font_name: str, size: float, colour_value: str, leading: float | None = None, label: str = "Text") -> float:
    style = ParagraphStyle("estate", fontName=font_name, fontSize=size, leading=leading or size * 1.35, textColor=HexColor(colour_value), alignment=TA_LEFT, splitLongWords=False)
    value = Paragraph(html.escape(text).replace("\n", "<br/>"), style)
    _, used = value.wrap(width, max_height)
    require(used <= max_height, f"{label} does not fit the approved print layout")
    value.drawOn(pdf, x, top - used)
    return used


def pdf_text_lines(text: str, font_name: str, size: float, width: float, label: str) -> list[str]:
    lines: list[str] = []
    for paragraph in str(text).splitlines() or [""]:
        words = paragraph.split()
        if not words:
            lines.append(""); continue
        current = ""
        for word in words:
            if pdfmetrics.stringWidth(word, font_name, size) > width:
                if current: lines.append(current); current = ""
                part = ""
                for character in word:
                    candidate = part + character
                    if pdfmetrics.stringWidth(candidate, font_name, size) <= width: part = candidate
                    else:
                        require(bool(part), f"{label} contains a glyph that cannot fit the approved print layout")
                        lines.append(part); part = character
                current = part
                continue
            candidate = f"{current} {word}".strip()
            if pdfmetrics.stringWidth(candidate, font_name, size) <= width: current = candidate
            else: lines.append(current); current = word
        if current: lines.append(current)
    return lines


def draw_pdf_fitted(pdf: canvas.Canvas, text: str, x: float, top: float, width: float, max_height: float, font_name: str, preferred_size: float, minimum_size: float, colour_value: str, label: str, max_lines: int | None = None) -> float:
    size = preferred_size
    while size >= minimum_size:
        lines = pdf_text_lines(text, font_name, size, width, label)
        leading = size * 1.2
        if (max_lines is None or len(lines) <= max_lines) and len(lines) * leading <= max_height:
            pdf.setFont(font_name, size); pdf.setFillColor(HexColor(colour_value)); y = top - size
            for line in lines: pdf.drawString(x, y, line); y -= leading
            return len(lines) * leading
        size -= 0.5
    raise ValueError(f"{label} does not fit the approved print layout even at {minimum_size:g} pt; shorten it or revise the template")


def draw_pdf_lines(pdf: canvas.Canvas, lines: list[str], x: float, top: float, font_name: str, size: float, colour_value: str, maximum: int) -> tuple[int, float]:
    count = min(len(lines), max(0, maximum)); leading = size * 1.35
    pdf.setFont(font_name, size); pdf.setFillColor(HexColor(colour_value)); y = top - size
    for line in lines[:count]: pdf.drawString(x, y, line); y -= leading
    return count, count * leading


def draw_pdf_photo(pdf: canvas.Canvas, asset: dict[str, Any] | None, payload: dict[str, Any], spec: dict[str, Any], x: float, y: float, width: float, height: float) -> None:
    if asset is None:
        pdf.setFillColor(HexColor(spec_colour(spec, "muted"))); pdf.rect(x, y, width, height, fill=1, stroke=0); return
    pixels = (max(1, round(width * 2)), max(1, round(height * 2)))
    pdf.drawImage(image_reader(prepared_image(asset, payload, spec, pixels)), x, y, width, height, preserveAspectRatio=False, mask="auto")


def draw_pdf_brochure_photo(
    pdf: canvas.Canvas,
    asset: dict[str, Any] | None,
    label: str,
    payload: dict[str, Any],
    spec: dict[str, Any],
    fonts: Fonts,
    x: float,
    y: float,
    width: float,
    height: float,
) -> None:
    if not label:
        draw_pdf_photo(pdf, asset, payload, spec, x, y, width, height)
        return
    size = 7.5
    while True:
        leading = size * 1.25
        lines = pdf_text_lines(label, fonts.pdf("body"), size, width - 12, "Brochure photo label")
        caption_height = len(lines) * leading + 8
        if caption_height <= height - 50 or size <= 6:
            break
        size -= 0.5
    require(caption_height <= height - 50, "Brochure photo label does not fit the approved print layout")
    draw_pdf_photo(pdf, asset, payload, spec, x, y + caption_height, width, height - caption_height)
    pdf.setFillColor(HexColor(spec_colour(spec, "muted")))
    pdf.rect(x, y, width, caption_height, fill=1, stroke=0)
    draw_pdf_lines(pdf, lines, x + 6, y + caption_height - 4, fonts.pdf("body"), size, spec_colour(spec, "text"), len(lines))


def draw_pdf_ber(pdf: canvas.Canvas, ber: dict[str, Any], x: float, y: float, max_width: float, max_height: float, spec: dict[str, Any], fonts: Fonts, display_board: bool = False) -> float:
    pdf.setFillColor(HexColor(spec["ber"]["background"])); pdf.rect(x, y, max_width, max_height, fill=1, stroke=0)
    artwork = ber_artwork(ber)
    current_x = x + 6
    if artwork:
        with Image.open(artwork) as image: ratio = image.width / image.height
        # The window-card box is 13% of the board height. Forty percent of
        # that box keeps the official motif above the 5% board-height rule
        # while preserving enough horizontal space for number and EPI text.
        motif_height = max(3 * MM_TO_PT, max_height * (0.5 if not display_board else 0.40))
        motif_height = min(motif_height, max_height - 8)
        motif_width = motif_height * ratio
        minimum_width = float(spec["ber"]["minimumWidthMm"]) * MM_TO_PT
        if motif_width < minimum_width: motif_width = minimum_width; motif_height = motif_width / ratio
        require(motif_width <= max_width * 0.62 and motif_height <= max_height - 4, "BER motif minimum size does not fit the approved layout")
        pdf.drawImage(str(artwork), current_x, y + (max_height - motif_height) / 2, motif_width, motif_height, preserveAspectRatio=True, mask="auto")
        current_x += motif_width + 8
    lines = ber_lines(ber)
    pdf.setFillColor(HexColor(spec_colour(spec, "text"))); pdf.setFont(fonts.pdf("body"), max(6.5, min(9, max_height / 5)))
    line_height = max_height / max(4, len(lines) + 1)
    for index, line in enumerate(lines):
        require(pdf.stringWidth(line, fonts.pdf("body"), max(6.5, min(9, max_height / 5))) <= x + max_width - current_x - 4, "BER text does not fit the approved layout")
        pdf.drawString(current_x, y + max_height - (index + 1.3) * line_height, line)
    return max_height


def footer_text(spec: dict[str, Any], payload: dict[str, Any], warnings: list[str]) -> str:
    lines = [str(value) for value in spec["footer"]["contactLines"] if str(value).strip()]
    if spec["footer"]["showLicenceNumber"]:
        agency = payload.get("agency") if isinstance(payload.get("agency"), dict) else {}
        licence = agency.get("licenceNumber") or payload.get("agencyLicenceNumber")
        if licence:
            lines.append(f"PSRA licence {licence}")
        else:
            warnings.append("The approved footer requires a PSRA licence number, but none was supplied.")
    return " | ".join(lines)


def draw_pdf_footer(pdf: canvas.Canvas, width: float, spec: dict[str, Any], payload: dict[str, Any], fonts: Fonts, warnings: list[str]) -> None:
    text = footer_text(spec, payload, warnings)
    if not text:
        return
    margin = float(spec["spacing"]["pageMarginsMm"][3]) * MM_TO_PT
    alignment = spec["footer"]["alignment"]
    pdf.setFillColor(HexColor(spec_colour(spec, "text"))); pdf.setFont(fonts.pdf("body"), 7.5)
    require(pdf.stringWidth(text, fonts.pdf("body"), 7.5) <= width - 2 * margin, "Footer text does not fit the approved layout")
    if alignment == "left": pdf.drawString(margin, 12, text)
    elif alignment == "right": pdf.drawRightString(width - margin, 12, text)
    else: pdf.drawCentredString(width / 2, 12, text)


def campaign_brochure(path: Path, payload: dict[str, Any], manifest: dict[str, Any], copy: dict[str, Any], fonts: Fonts, warnings: list[str]) -> None:
    spec = payload["brandSpec"]; facts = property_facts(payload); layout = layout_set(spec, facts)["brochure"]
    if layout.get("template") == "editorial-a4":
        editorial_brochure(path, payload, manifest, copy, fonts, warnings)
        return
    width, height = page_points(layout, "brochure")
    top_mm, right_mm, bottom_mm, left_mm = map(float, spec["spacing"]["pageMarginsMm"])
    top, right, bottom, left = top_mm*MM_TO_PT, right_mm*MM_TO_PT, bottom_mm*MM_TO_PT, left_mm*MM_TO_PT
    usable_width = width - left - right
    require(usable_width > 180, "Brochure margins leave insufficient content width")
    photos = brochure_photos(payload, manifest); labels = brochure_photo_labels(payload, photos); ber = facts.get("ber") if isinstance(facts.get("ber"), dict) else {}
    pdf = canvas.Canvas(str(path), pagesize=(width, height), pageCompression=1)
    pdf.setTitle(str(facts.get("address", "Property brochure"))); pdf.setAuthor(str(spec.get("agencyName", "")))

    # Page one: hero, address and commercial summary.
    pdf.setFillColor(HexColor(spec_colour(spec,"background"))); pdf.rect(0,0,width,height,fill=1,stroke=0)
    hero_height = height * float(layout["heroRatio"])
    hero = photos[0] if photos else None
    draw_pdf_brochure_photo(pdf, hero, labels.get(hero["id"], "") if hero else "", payload, spec, fonts, 0, height-hero_height, width, hero_height)
    draw_pdf_logo(pdf,width,height,spec,manifest)
    y = height - hero_height - top
    title = str(copy["headline"])
    used = draw_pdf_fitted(pdf,title,left,y,usable_width,90,fonts.pdf("heading"),min(27,max(18,width/22)),16,spec_colour(spec,"text"),"Campaign headline",5)
    y -= used + 10
    price = display_price(facts)
    used = draw_pdf_fitted(pdf,str(price),left,y,usable_width,36,fonts.pdf("heading"),14,10,spec_colour(spec,"primary"),"Property price",2); y -= used+10
    summary = str(copy["description"])
    excerpt = summary if len(summary) <= 620 else summary[:summary.rfind(" ",0,620)] + "..."
    excerpt_lines=pdf_text_lines(excerpt,fonts.pdf("body"),9.5,usable_width,"Campaign description")
    excerpt_capacity=max(0,math.floor(max(0,y-bottom-40)/(9.5*1.35)))
    if excerpt_capacity:
        visible=excerpt_lines[:excerpt_capacity]
        if len(visible)<len(excerpt_lines):visible[-1]=visible[-1].rstrip(".")+"..."
        draw_pdf_lines(pdf,visible,left,y,fonts.pdf("body"),9.5,spec_colour(spec,"text"),len(visible))
    draw_pdf_footer(pdf,width,spec,payload,fonts,warnings); pdf.showPage()

    # Following pages flow the complete source copy without clipping.
    gutter = float(spec["spacing"]["gutterMm"]) * MM_TO_PT
    gallery_height = min(height*0.26, 150)
    ber_height=max(44,float(spec["ber"]["minimumWidthMm"])*0.75*MM_TO_PT)
    first_details_page=True

    def begin_details_page(label: str) -> float:
        nonlocal first_details_page
        pdf.setFillColor(HexColor(spec_colour(spec,"background")));pdf.rect(0,0,width,height,fill=1,stroke=0)
        page_y=height-top
        if first_details_page and len(photos)>1:
            gallery_y=height-top-gallery_height;columns=min(3,max(1,int(spec["spacing"]["gridColumns"])//4));cell_width=(usable_width-gutter*(columns-1))/columns
            for index,asset in enumerate(photos[1:1+columns]):draw_pdf_brochure_photo(pdf,asset,labels.get(asset["id"],""),payload,spec,fonts,left+index*(cell_width+gutter),gallery_y,cell_width,gallery_height)
            page_y=gallery_y-18
        first_details_page=False
        used_heading=draw_pdf_fitted(pdf,label,left,page_y,usable_width,40,fonts.pdf("heading"),17,14,spec_colour(spec,"text"),label,2)
        return page_y-used_heading-8

    description_lines=pdf_text_lines(summary,fonts.pdf("body"),9.5,usable_width,"Campaign description");y=begin_details_page("Property details")
    while description_lines:
        capacity=math.floor(max(0,y-(bottom+ber_height+30))/(9.5*1.35))
        require(capacity>0,"Campaign description does not fit the approved brochure layout")
        count,used_body=draw_pdf_lines(pdf,description_lines,left,y,fonts.pdf("body"),9.5,spec_colour(spec,"text"),capacity);description_lines=description_lines[count:];y-=used_body
        if description_lines:
            draw_pdf_footer(pdf,width,spec,payload,fonts,warnings);pdf.showPage();y=begin_details_page("Property details continued")
    y-=12
    features=[str(value) for value in copy["features"]]
    if features:
        feature_lines=[]
        for feature in features:feature_lines.extend(pdf_text_lines(f"- {feature}",fonts.pdf("body"),8.8,usable_width,"Campaign features"))
        required=35+min(len(feature_lines),6)*8.8*1.35+10
        if y-(bottom+ber_height+20)<required:
            draw_pdf_footer(pdf,width,spec,payload,fonts,warnings);pdf.showPage();y=begin_details_page("Key features")
        else:
            used_heading=draw_pdf_fitted(pdf,"Key features",left,y,usable_width,35,fonts.pdf("heading"),14,12,spec_colour(spec,"text"),"Key features heading",2);y-=used_heading+6
        while feature_lines:
            capacity=math.floor(max(0,y-(bottom+ber_height+20))/(8.8*1.35));require(capacity>0,"Campaign features do not fit the approved brochure layout")
            count,used_features=draw_pdf_lines(pdf,feature_lines,left,y,fonts.pdf("body"),8.8,spec_colour(spec,"text"),capacity);feature_lines=feature_lines[count:];y-=used_features
            if feature_lines:
                draw_pdf_footer(pdf,width,spec,payload,fonts,warnings);pdf.showPage();y=begin_details_page("Key features continued")
        y-=10
    if y-bottom<ber_height:
        draw_pdf_footer(pdf,width,spec,payload,fonts,warnings);pdf.showPage();y=begin_details_page("Building Energy Rating")
    draw_pdf_ber(pdf,ber,left,bottom,usable_width,ber_height,spec,fonts)
    draw_pdf_footer(pdf,width,spec,payload,fonts,warnings)

    # CRM gallery selections can be larger than the legacy brochure strip. Keep
    # legacy output unchanged when no explicit brochure gallery order is supplied.
    if payload.get("brochurePhotoOrder") is not None:
        columns=min(3,max(1,int(spec["spacing"]["gridColumns"])//4))
        rows=2
        page_photos=columns*rows
        remaining=photos[1+columns:]
        for start in range(0,len(remaining),page_photos):
            pdf.showPage();pdf.setFillColor(HexColor(spec_colour(spec,"background")));pdf.rect(0,0,width,height,fill=1,stroke=0)
            page_y=height-top
            used_heading=draw_pdf_fitted(pdf,"Property photographs",left,page_y,usable_width,40,fonts.pdf("heading"),17,14,spec_colour(spec,"text"),"Property photographs",2)
            grid_top=page_y-used_heading-10
            cell_width=(usable_width-gutter*(columns-1))/columns
            cell_height=(grid_top-bottom-20-gutter*(rows-1))/rows
            require(cell_height>80,"Brochure margins leave insufficient gallery space")
            for index,asset in enumerate(remaining[start:start+page_photos]):
                column=index%columns;row=index//columns
                x=left+column*(cell_width+gutter);y=grid_top-(row+1)*cell_height-row*gutter
                draw_pdf_brochure_photo(pdf,asset,labels.get(asset["id"],""),payload,spec,fonts,x,y,cell_width,cell_height)
            draw_pdf_footer(pdf,width,spec,payload,fonts,warnings)
    pdf.save()


def editorial_brochure(
    path: Path,
    payload: dict[str, Any],
    manifest: dict[str, Any],
    copy: dict[str, Any],
    fonts: Fonts,
    warnings: list[str],
    *,
    compact: bool = False,
) -> None:
    spec = payload["brandSpec"]
    facts = property_facts(payload)
    layout = layout_set(spec, facts)["brochure"]
    address = str(facts.get("address") or copy["headline"])
    photos = brochure_photos(payload, manifest)
    labels = brochure_photo_labels(payload, photos)
    ber = facts.get("ber") if isinstance(facts.get("ber"), dict) else {}
    document = EditorialBrochure()
    large_photo_pack = len(photos) > 20
    photo_scale = EDITORIAL_LARGE_PACK_PHOTO_SCALE if large_photo_pack else 2
    photo_quality = EDITORIAL_LARGE_PACK_PHOTO_QUALITY if large_photo_pack else 83
    if compact:
        photo_scale, photo_quality = 1, 65

    def photo_source(asset: dict[str, Any], width: float, height: float) -> str:
        image = prepared_image(
            asset,
            payload,
            spec,
            (round(width * photo_scale), round(height * photo_scale)),
        )
        with io.BytesIO() as stream:
            image.save(stream, "JPEG", quality=photo_quality, optimize=True)
            return document.asset(stream.getvalue(), "image/jpeg")

    def excerpt(value: str, limit: int) -> str:
        if len(value) <= limit:
            return value
        prefix = value[:limit - 1]
        return (prefix.rsplit(" ", 1)[0] or prefix) + "…"

    primary = spec_colour(spec, "primary")
    paper = spec_colour(spec, "background")
    ink = spec_colour(spec, "text")
    price_colour = spec_colour(spec, "accent")

    def on_colour(colour: str) -> str:
        rgb = ImageColor.getrgb(colour)
        return max(("#FFFFFF", "#000000"), key=lambda text: contrast(rgb, ImageColor.getrgb(text)))

    logo = find_logo(spec, manifest)
    artwork = ber_artwork(ber)
    badge = document.file(artwork, "image/png") if artwork else None
    badge_width = max(32, float(spec["ber"]["minimumWidthMm"])) * MM_TO_PT
    badge_background = safe_colour(spec["ber"]["background"], "ber.background")
    letting = facts.get("transactionType") == "letting"
    price = display_price(facts)
    price_label = "Rent" if letting else "Price"
    hero_height = min(330, 841.89 * float(layout["heroRatio"]))
    logo_minimum_width = float(spec["logos"]["minimumWidthPx"]) * PX_TO_PT
    logo_width = max(EDITORIAL_LOGO_BASE_WIDTH_PT, logo_minimum_width)
    cover_logo_width = max(EDITORIAL_COVER_LOGO_BASE_WIDTH_PT, logo_minimum_width)
    logo_alignment = spec["logos"]["placement"].split("-")[-1] if logo else ""
    logo_clear_ratio = float(spec["logos"]["clearSpaceRatio"])
    logo_height = 90
    cover_logo_height = 90
    logo_top = 20
    cover_logo_top = 18
    logo_clear = logo_width * logo_clear_ratio
    cover_logo_clear = cover_logo_width * logo_clear_ratio
    if logo:
        with Image.open(logo["path"]) as source:
            logo_ratio = source.width / source.height

        def fitted_logo(target_width: float, masthead_height: float) -> tuple[float, float, float, float]:
            # Centre placement shares the upper masthead with a heading below it.
            available_height = 95 if logo_alignment == "centre" else masthead_height
            maximum_width = available_height / (1 / logo_ratio + 2 * logo_clear_ratio)
            width = min(target_width, maximum_width)
            height = width / logo_ratio
            clear = width * logo_clear_ratio
            top = (available_height - height) / 2
            return width, height, clear, top

        logo_width, logo_height, logo_clear, logo_top = fitted_logo(logo_width, 140)
        cover_logo_width, cover_logo_height, cover_logo_clear, cover_logo_top = fitted_logo(cover_logo_width, 142)
        require(
            logo_width >= logo_minimum_width and cover_logo_width >= logo_minimum_width,
            "The approved logo configuration does not fit the approved brochure layout because its aspect ratio, minimum width and clear space are incompatible",
        )
    else:
        logo_clear = cover_logo_clear = 38
    pages = [{
        "kind": "cover",
        "heading": category_heading(facts),
        "hero": {"src": photo_source(photos[0], 573, hero_height), "alt": "Lead property photograph", "h": hero_height, "label": labels.get(photos[0]["id"], "")} if photos else None,
        "badge": badge if spec["ber"]["placement"] == "sidebar" and badge_width <= 150 else None,
        "badge_width": badge_width,
        "badge_background": badge_background,
        "title": copy["headline"],
        "subtitle": excerpt(address, 95) if address.casefold() not in copy["headline"].casefold() else "",
        "intro": excerpt(str(copy["description"]), 240),
        "summary": excerpt(str(copy["features"][0]), 130) if copy["features"] else "",
        "price_label": price_label,
        "price": price if len(price) <= 85 else None,
        "method": transaction_method(facts),
    }]
    # Larger selections use two columns to limit the number of preview files.
    per_page = 2 if len(photos) <= 20 else 4
    for start in range(1, len(photos), per_page):
        group = photos[start:start + per_page]
        columns = 2 if len(group) > 2 else 1
        rows = math.ceil(len(group) / columns)
        width = (511 - 10 * (columns - 1)) / columns
        height = min(490, (601 - 10 * (rows - 1)) / rows)
        panels = [
            {"x": 42 + index % columns * (width + 10), "y": 172 + index // columns * (height + 10),
             "w": width, "h": height, "src": photo_source(photo, width, height), "alt": f"Property photograph {start + index + 1}", "label": labels.get(photo["id"], "")}
            for index, photo in enumerate(group)
        ]
        pages.append({"kind": "gallery", "heading": "Property", "photos": panels})

    first_floor_plan = len(pages)
    for asset in manifest.get("assets", []):
        if asset["kind"] != "floor_plan":
            continue
        if asset["contentType"] in {"image/jpeg", "image/png"}:
            check_floor_plan_count(len(pages) - first_floor_plan + 1)
            with Image.open(asset["path"]) as image:
                append_floor_plan(document, pages, ImageOps.exif_transpose(image), asset["filename"], compact=compact)
        elif asset["contentType"] == "application/pdf":
            with closing(pdfium.PdfDocument(asset["path"])) as plan:
                check_floor_plan_count(len(pages) - first_floor_plan + len(plan))
                for page in plan:
                    with closing(page), closing(page.render(scale=1200 / max(page.get_size()))) as bitmap:
                        append_floor_plan(document, pages, bitmap.to_pil(), asset["filename"], compact=compact)
        else:
            warnings.append(f"Floor plan '{asset['filename']}' needs to be a PDF, PNG or JPEG to appear in the brochure.")

    document.render(path, {
        "title": address,
        "agency": spec["agencyName"],
        "logo": document.file(Path(logo["path"]), logo["contentType"]) if logo else None,
        "logo_alignment": logo_alignment,
        "logo_width": logo_width,
        "cover_logo_width": cover_logo_width,
        "logo_height": logo_height,
        "cover_logo_height": cover_logo_height,
        "logo_top": logo_top,
        "cover_logo_top": cover_logo_top,
        "logo_clear": logo_clear,
        "cover_logo_clear": cover_logo_clear,
        "primary": primary,
        "on_primary": on_colour(primary),
        "price_colour": price_colour,
        "on_price": on_colour(price_colour),
        "background": paper,
        "ink": ink,
        "label": primary if contrast(ImageColor.getrgb(primary), ImageColor.getrgb(paper)) >= 4.5 else ink,
        "heading_font": document.file(fonts.paths["heading"], "font/ttf"),
        "body_font": document.file(fonts.paths["body"], "font/ttf"),
        "pages": pages,
        "details": {
            "address": address,
            "description": copy["description"],
            "features": copy["features"],
            "feature_style": spec["content"]["featureStyle"],
            "accommodation": accommodation_rows(facts),
            "contact": footer_text(spec, payload, warnings).replace(" | ", "\n"),
            "price": price,
            "price_label": price_label,
            "ber": ber_lines(ber),
            "badge": badge,
            "badge_width": badge_width,
            "badge_background": badge_background,
        },
    })


def append_floor_plan(
    document: EditorialBrochure,
    pages: list[dict[str, Any]],
    image: Image.Image,
    name: str,
    *,
    compact: bool,
) -> None:
    dimensions, quality = ((650, 760), 70) if compact else ((900, 1057), 80)
    with io.BytesIO() as stream:
        ImageOps.contain(image.convert("RGB"), dimensions).save(stream, "JPEG", quality=quality, optimize=True)
        src = document.asset(stream.getvalue(), "image/jpeg")
    pages.append({
        "kind": "floor-plan",
        "heading": "Floor Plans",
        "photos": [{"x": 42, "y": 172, "w": 511, "h": 600, "src": src, "alt": name, "contain": True}],
    })


def check_floor_plan_count(count: int) -> None:
    require(
        count <= MAX_EDITORIAL_FLOOR_PLAN_PAGES,
        f"Editorial A4 supports up to {MAX_EDITORIAL_FLOOR_PLAN_PAGES} floor plan pages; select fewer floor plans",
    )


def window_card(path: Path, payload: dict[str, Any], manifest: dict[str, Any], copy: dict[str, Any], fonts: Fonts, warnings: list[str]) -> None:
    spec=payload["brandSpec"];facts=property_facts(payload);layout=layout_set(spec,facts)["windowCard"];width,height=page_points(layout,"windowCard")
    margins=list(map(float,spec["spacing"]["pageMarginsMm"])); top,right,bottom,left=[value*MM_TO_PT for value in margins]
    usable_width=width-left-right;photos=campaign_photos(payload,manifest);ber=facts.get("ber") if isinstance(facts.get("ber"),dict) else {}
    pdf=canvas.Canvas(str(path),pagesize=(width,height),pageCompression=1);pdf.setTitle(f"Window card {facts.get('address','')}")
    pdf.setFillColor(HexColor(spec_colour(spec,"background")));pdf.rect(0,0,width,height,fill=1,stroke=0)
    hero_height=height*float(layout["heroRatio"]);draw_pdf_photo(pdf,photos[0] if photos else None,payload,spec,0,height-hero_height,width,hero_height);draw_pdf_logo(pdf,width,height,spec,manifest)
    y=height-hero_height-top
    used=draw_pdf_fitted(pdf,str(copy["headline"]),left,y,usable_width*0.68,80,fonts.pdf("heading"),min(31,max(18,width/30)),16,spec_colour(spec,"text"),"Window-card headline",5);y-=used+8
    price=display_price(facts);draw_pdf_fitted(pdf,str(price),left,y,usable_width*0.62,40,fonts.pdf("heading"),16,10,spec_colour(spec,"primary"),"Window-card price",2)
    ber_width=max(usable_width*0.30,float(spec["ber"]["minimumWidthMm"])*MM_TO_PT);ber_height=max(height*0.13,48)
    require(ber_width<usable_width*0.55,"BER minimum width leaves insufficient window-card content space")
    ber_x=width-right-ber_width;ber_y=max(bottom+15,y-ber_height+5);draw_pdf_ber(pdf,ber,ber_x,ber_y,ber_width,ber_height,spec,fonts,True)
    draw_pdf_footer(pdf,width,spec,payload,fonts,warnings);pdf.save()


def word_colour(value: str) -> RGBColor:
    return RGBColor.from_string(value.lstrip("#"))


def set_cell_padding(cell, value: int=160) -> None:
    properties=cell._tc.get_or_add_tcPr();margins=properties.first_child_found_in("w:tcMar")
    if margins is None:margins=OxmlElement("w:tcMar");properties.append(margins)
    for side in ("top","start","bottom","end"):
        node=margins.find(qn(f"w:{side}"))
        if node is None:node=OxmlElement(f"w:{side}");margins.append(node)
        node.set(qn("w:w"),str(value));node.set(qn("w:type"),"dxa")


def add_docx_picture(document: Document, asset: dict[str, Any], payload: dict[str, Any], spec: dict[str, Any], width_mm: float, height_mm: float) -> None:
    pixels=(max(1,round(width_mm/25.4*180)),max(1,round(height_mm/25.4*180)))
    image=prepared_image(asset,payload,spec,pixels);stream=io.BytesIO();image.save(stream,"JPEG",quality=90);stream.seek(0)
    paragraph=document.add_paragraph();paragraph.alignment=WD_ALIGN_PARAGRAPH.CENTER;paragraph.add_run().add_picture(stream,width=Mm(width_mm),height=Mm(height_mm))


def add_docx_photo_label(paragraph, label: str, fonts: Fonts, spec: dict[str, Any]) -> None:
    if not label:
        return
    paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = paragraph.add_run(label)
    run.font.name = fonts.word("body")
    run.font.size = Pt(8)
    run.font.color.rgb = word_colour(spec_colour(spec, "text"))


def campaign_docx(path: Path, payload: dict[str, Any], manifest: dict[str, Any], copy: dict[str, Any], fonts: Fonts, warnings: list[str]) -> None:
    spec=payload["brandSpec"];facts=property_facts(payload);layout=layout_set(spec,facts)["brochure"]
    require(layout["unit"]=="mm","DOCX brochure layout must use millimetres")
    document=Document();section=document.sections[0];section.page_width=Mm(float(layout["width"]));section.page_height=Mm(float(layout["height"]));section.orientation=WD_ORIENT.PORTRAIT if layout["orientation"]=="portrait" else WD_ORIENT.LANDSCAPE
    top,right,bottom,left=map(float,spec["spacing"]["pageMarginsMm"]);section.top_margin=Mm(top);section.right_margin=Mm(right);section.bottom_margin=Mm(bottom);section.left_margin=Mm(left)
    normal=document.styles["Normal"];normal.font.name=fonts.word("body");normal.font.size=Pt(10.5);normal.font.bold=spec["typography"]["body"]["weight"]>=600;normal.font.color.rgb=word_colour(spec_colour(spec,"text"))
    title_style=document.styles["Title"];title_style.font.name=fonts.word("heading");title_style.font.size=Pt(27);title_style.font.bold=spec["typography"]["heading"]["weight"]>=600;title_style.font.color.rgb=word_colour(spec_colour(spec,"text"))
    title_properties=title_style.element.get_or_add_pPr();title_border=title_properties.find(qn("w:pBdr"))
    if title_border is not None:title_properties.remove(title_border)
    photos=brochure_photos(payload,manifest);labels=brochure_photo_labels(payload,photos);usable_width=float(layout["width"])-left-right
    if photos:
        add_docx_picture(document,photos[0],payload,spec,usable_width,min(float(layout["height"])*float(layout["heroRatio"])*0.75,110))
        add_docx_photo_label(document.add_paragraph(),labels.get(photos[0]["id"],""),fonts,spec)
    document.add_paragraph(str(copy["headline"]),style="Title")
    price=display_price(facts);paragraph=document.add_paragraph();run=paragraph.add_run(str(price));run.bold=True;run.font.name=fonts.word("heading");run.font.size=Pt(16);run.font.color.rgb=word_colour(spec_colour(spec,"primary"))
    document.add_paragraph(str(copy["description"]))
    heading=document.add_paragraph();run=heading.add_run("Key features");run.bold=True;run.font.name=fonts.word("heading");run.font.size=Pt(15);run.font.color.rgb=word_colour(spec_colour(spec,"text"))
    for feature in copy["features"]:document.add_paragraph(str(feature),style="List Bullet")
    if len(photos)>1:
        document.add_page_break();columns=min(3,max(1,int(spec["spacing"]["gridColumns"])//4));photo_rows=math.ceil((len(photos)-1)/columns) if payload.get("brochurePhotoOrder") is not None else 1;table=document.add_table(rows=photo_rows,cols=columns);table.autofit=False
        cell_width=(usable_width-float(spec["spacing"]["gutterMm"])*(columns-1))/columns
        for index,cell in enumerate(cell for row in table.rows for cell in row.cells):
            set_cell_padding(cell,80);cell.vertical_alignment=WD_CELL_VERTICAL_ALIGNMENT.CENTER
            if index+1<len(photos):
                photo=photos[index+1];picture=prepared_image(photo,payload,spec,(700,450));stream=io.BytesIO();picture.save(stream,"JPEG",quality=88);stream.seek(0);cell.paragraphs[0].add_run().add_picture(stream,width=Mm(cell_width-2));add_docx_photo_label(cell.add_paragraph(),labels.get(photo["id"],""),fonts,spec)
    ber=facts.get("ber") if isinstance(facts.get("ber"),dict) else {};heading=document.add_paragraph();run=heading.add_run("Building Energy Rating");run.bold=True;run.font.name=fonts.word("heading");run.font.size=Pt(14)
    artwork=ber_artwork(ber)
    if artwork:document.add_paragraph().add_run().add_picture(str(artwork),width=Mm(max(float(spec["ber"]["minimumWidthMm"]),35)))
    for line in ber_lines(ber):document.add_paragraph(line)
    footer=footer_text(spec,payload,warnings)
    if footer:
        paragraph=section.footer.paragraphs[0];align=spec["footer"]["alignment"];paragraph.alignment={"left":WD_ALIGN_PARAGRAPH.LEFT,"centre":WD_ALIGN_PARAGRAPH.CENTER,"right":WD_ALIGN_PARAGRAPH.RIGHT}[align];paragraph.add_run(footer).font.size=Pt(8)
    logo=find_logo(spec,manifest)
    if logo:
        header=section.header.paragraphs[0];place=spec["logos"]["placement"];header.alignment=WD_ALIGN_PARAGRAPH.LEFT if place.endswith("left") else WD_ALIGN_PARAGRAPH.RIGHT if place.endswith("right") else WD_ALIGN_PARAGRAPH.CENTER;header.add_run().add_picture(str(logo["path"]),width=Mm(max(20,float(spec["logos"]["minimumWidthPx"])*25.4/96)))
    document.core_properties.title=str(facts.get("address","Property brochure"));document.core_properties.author=str(spec["agencyName"]);document.save(path)


def luminance(rgb: tuple[int, int, int]) -> float:
    values=[]
    for value in rgb:
        channel=value/255
        values.append(channel/12.92 if channel<=0.04045 else ((channel+0.055)/1.055)**2.4)
    return 0.2126*values[0]+0.7152*values[1]+0.0722*values[2]


def contrast(left: tuple[int, int, int], right: tuple[int, int, int]) -> float:
    a,b=luminance(left),luminance(right);return (max(a,b)+0.05)/(min(a,b)+0.05)


def validate_social_overlay(spec: dict[str, Any]) -> str:
    primary=ImageColor.getrgb(spec_colour(spec,"primary"));alpha=float(spec["imagery"]["overlayOpacity"])
    composites=[]
    for background in ((0,0,0),(255,255,255)):
        composites.append(tuple(round(alpha*primary[index]+(1-alpha)*background[index]) for index in range(3)))
    candidates={"white":min(contrast(pixel,(255,255,255)) for pixel in composites),"black":min(contrast(pixel,(0,0,0)) for pixel in composites)}
    selected=max(candidates,key=candidates.get)
    require(candidates[selected]>=3,"Social overlay contrast is unsafe across light and dark property photos; increase imagery.overlayOpacity or choose a darker or lighter primary colour")
    return selected


def social_text_colour(image: Image.Image, box: tuple[int,int,int,int]) -> str:
    sample=image.crop(box).convert("RGB");sample.thumbnail((64,64));pixels=list(sample.getdata())
    white_min=min(contrast(pixel,(255,255,255)) for pixel in pixels);black_min=min(contrast(pixel,(0,0,0)) for pixel in pixels)
    if white_min>=3:return "white"
    if black_min>=3:return "black"
    raise ValueError("Approved social overlay does not provide reliable text contrast; increase overlay opacity or change its colour")


def social_ber_box(image: Image.Image, spec: dict[str, Any]) -> tuple[int, int, int, int]:
    width, height = image.size
    panel_width = max(round(width * 0.40), round(float(spec["ber"]["minimumWidthMm"]) * 96 / 25.4))
    panel_height = max(round(height * 0.16), 180)
    require(panel_width<width*0.7 and panel_height<height*0.35,"BER minimum size does not fit the approved social layout")
    placement = spec["ber"]["placement"]
    margin = max(16, width // 45)
    x = width - panel_width - margin
    y = margin if placement in {"details", "sidebar"} else height - panel_height - margin
    return x, y, x + panel_width, y + panel_height


def draw_social_ber(image: Image.Image, ber: dict[str, Any], spec: dict[str, Any], fonts: Fonts, warnings: list[str]) -> None:
    x, y, right, bottom = social_ber_box(image, spec)
    panel_width, panel_height = right - x, bottom - y
    margin = max(16, image.width // 45)
    draw=ImageDraw.Draw(image);draw.rounded_rectangle((x,y,x+panel_width,y+panel_height),radius=min(12,int(spec["imagery"]["cornerRadiusPx"])),fill=spec["ber"]["background"])
    artwork=ber_artwork(ber);text_x=x+margin
    if artwork:
        with Image.open(artwork) as source:
            motif=source.convert("RGBA");motif_height=max(17,round(panel_height*0.38));motif.thumbnail((round(panel_width*0.62),motif_height),Image.Resampling.LANCZOS)
        image.paste(motif,(x+margin,y+margin),motif);text_x=x+margin
    elif ber.get("exempt") is not True:
        warnings.append("Social graphics use a BER text placeholder because rating or issue date is missing.")
    body=fonts.pil("body",max(14,min(24,image.width//55)));lines=ber_lines(ber);line_y=y+panel_height-margin-body.size*len(lines)
    for line in lines:
        require(draw.textbbox((0,0),line,font=body)[2]<=panel_width-2*margin,"BER text does not fit the approved social layout")
        draw.text((text_x,line_y),line,font=body,fill=spec_colour(spec,"text"));line_y+=round(body.size*1.15)


def social_image(path: Path, payload: dict[str, Any], manifest: dict[str, Any], copy: dict[str, Any], fonts: Fonts, layout_name: str, warnings: list[str]) -> None:
    spec=payload["brandSpec"];facts=property_facts(payload);layout=layout_set(spec,facts)[layout_name];size=pixel_dimensions(layout,layout_name);photos=campaign_photos(payload,manifest)
    image=prepared_image(photos[0],payload,spec,size) if photos else Image.new("RGB",size,spec_colour(spec,"muted"))
    overlay_height=round(size[1]*(1-float(layout["heroRatio"])));overlay_height=max(overlay_height,round(size[1]*0.24))
    overlay=Image.new("RGBA",size,(0,0,0,0));draw=ImageDraw.Draw(overlay);rgb=ImageColor.getrgb(spec_colour(spec,"primary"));alpha=round(float(spec["imagery"]["overlayOpacity"])*255);draw.rectangle((0,size[1]-overlay_height,size[0],size[1]),fill=(*rgb,alpha))
    image=Image.alpha_composite(image.convert("RGBA"),overlay);draw=ImageDraw.Draw(image);margin=max(24,size[0]//16);y=size[1]-overlay_height+margin
    text_fill=social_text_colour(image.convert("RGB"),(0,size[1]-overlay_height,size[0],size[1]))
    price=display_price(facts);price_font,price_lines,price_leading=fitted_pil_lines(draw,str(price),fonts,"body",max(20,size[0]//34),max(14,round(18*size[0]/1080)),size[0]-2*margin,max(36,overlay_height//4),2,"Social property price")
    price_height=len(price_lines)*price_leading
    title_font,title_lines,title_leading=fitted_pil_lines(draw,str(copy["headline"]),fonts,"heading",max(28,size[0]//19),max(16,round(24*size[0]/1080)),size[0]-2*margin,overlay_height-3*margin-price_height,5,"Social campaign headline")
    copy_boxes=[]
    for line in title_lines:
        box=draw.textbbox((margin,y),line,font=title_font)
        copy_boxes.append(box)
        draw.text((margin,y),line,font=title_font,fill=text_fill)
        y+=title_leading
    price_y=size[1]-margin-price_height
    for line in price_lines:
        box=draw.textbbox((margin,price_y),line,font=price_font)
        copy_boxes.append(box)
        draw.text((margin,price_y),line,font=price_font,fill=text_fill)
        price_y+=price_leading
    ber_box=social_ber_box(image,spec)
    require(not any(boxes_overlap(ber_box,box) for box in copy_boxes),"Approved BER panel overlaps social campaign copy")
    draw_social_ber(image,facts.get("ber") if isinstance(facts.get("ber"),dict) else {},spec,fonts,warnings)
    paste_logo(image,spec,manifest,[ber_box,*copy_boxes]);image.convert("RGB").save(path,"PNG",optimize=True)


def first_page_preview(pdf_path: Path, image_path: Path) -> None:
    document=pdfium.PdfDocument(str(pdf_path))
    try:
        require(len(document)>0,"Print preview PDF has no pages")
        page=document[0];width,height=float(page.get_width()),float(page.get_height());scale=min(2.0,1600/max(width,height,1));require(max(1,math.ceil(width*scale))*max(1,math.ceil(height*scale))<=MAX_PDF_PREVIEW_PIXELS,"Print preview exceeds the rendering pixel limit");image=page.render(scale=scale).to_pil().convert("RGB");page.close()
        image.save(image_path,"PNG",optimize=True)
    finally:document.close()


def render_brand(spec_path: Path, manifest_path: Path, output: Path) -> None:
    spec=load_json(spec_path);manifest=load_json(manifest_path);validate_spec(spec);warnings:list[str]=[];fonts=Fonts(spec,manifest,warnings);output.mkdir(parents=True,exist_ok=True)
    files=[]
    synthetic_path=output/".brand-synthetic-property.png"
    synthetic=Image.new("RGB",(1600,1200),"#E9EEF2");draw=ImageDraw.Draw(synthetic)
    draw.rectangle((800,0,1600,1200),fill="#273746");draw.polygon(((130,650),(520,310),(910,650)),fill="#8FA6B8");draw.rectangle((210,640,840,1120),fill="#F4F0E8");draw.rectangle((490,790,670,1120),fill="#35516A");draw.rectangle((1000,500,1510,1110),fill="#111A22");draw.polygon(((930,520),(1250,240),(1580,520)),fill="#53697B")
    synthetic.save(synthetic_path,"PNG",optimize=True)
    try:
        synthetic_manifest={"assets":[*manifest.get("assets",[]),{"id":"brand-synthetic-property","filename":"synthetic-property.png","kind":"photo","contentType":"image/png","path":str(synthetic_path)}]}
        sample_facts={"berRating":"A","berNumber":"123456789","berEpi":"45.2","berIssueDate":"2026-06-01"}
        sample_copy={"headline":"Sample property address","description":"Brand preview property description.","features":["Three bedrooms"],"socialCaptions":["Property preview"],"approvalEmail":"Preview"}
        social_samples=(
            ("brand-social-square.png","socialSquare",{"address":"Sample property address","marketingType":"sale","price":475000,"factsStatus":"confirmed","facts":sample_facts}),
            ("brand-social-portrait.png","socialPortrait",{"address":"Sample property address","marketingType":"letting","price":2450,"factsStatus":"confirmed","facts":{**sample_facts,"rentPeriod":"month"}}),
        )
        for filename,layout_name,property_value in social_samples:
            sample_payload={"brandSpec":spec,"property":property_value,"photoOrder":["brand-synthetic-property"],"crops":{"brand-synthetic-property":"centre"}}
            social_image(output/filename,sample_payload,synthetic_manifest,sample_copy,fonts,layout_name,warnings);files.append({"path":filename,"filename":filename,"kind":"brand-preview","contentType":"image/png"})
        print_samples=(
            ("sales","brand-brochure-preview.png","brand-window-preview.png",{"address":"Sample sale property address","marketingType":"sale","price":475000,"factsStatus":"confirmed","facts":sample_facts}),
            ("lettings","brand-lettings-brochure-preview.png","brand-lettings-window-preview.png",{"address":"Sample letting property address","marketingType":"letting","price":2450,"factsStatus":"confirmed","facts":{**sample_facts,"rentPeriod":"month"}}),
        )
        for transaction,brochure_name,window_name,property_value in print_samples:
            sample_payload={"brandSpec":spec,"property":{**property_value,"category":"residential"},"photoOrder":["brand-synthetic-property"],"crops":{"brand-synthetic-property":"centre"}}
            brochure_pdf=output/f".brand-{transaction}-brochure.pdf";window_pdf=output/f".brand-{transaction}-window.pdf"
            try:
                campaign_brochure(brochure_pdf,sample_payload,synthetic_manifest,sample_copy,fonts,warnings)
                window_card(window_pdf,sample_payload,synthetic_manifest,sample_copy,fonts,warnings)
                first_page_preview(brochure_pdf,output/brochure_name);first_page_preview(window_pdf,output/window_name)
                for filename in (brochure_name,window_name):files.append({"path":filename,"filename":filename,"kind":"brand-preview","contentType":"image/png"})
            finally:
                brochure_pdf.unlink(missing_ok=True);window_pdf.unlink(missing_ok=True)
    finally:synthetic_path.unlink(missing_ok=True)
    spec["warnings"] = list(dict.fromkeys([*spec["warnings"], *warnings]))[:100]
    spec_file=output/"brand-specification.json";dump_json(spec_file,spec);files.append({"path":spec_file.name,"filename":spec_file.name,"kind":"brand-specification","contentType":"application/json"})
    lines=[f"# {spec['agencyName']} brand specification","","## Colours",""]+[f"- {key}: `{value}`" for key,value in spec["colours"].items()]+["","## Typography","",f"- Heading: {spec['typography']['heading']['family']} {spec['typography']['heading']['weight']}",f"- Body: {spec['typography']['body']['family']} {spec['typography']['body']['weight']}","","## Evidence",""]+[f"- [{item['status']}] {item['rule']}: {item['detail']}" for item in spec["evidence"]]+["","## Warnings",""]+[f"- {value}" for value in spec["warnings"]]
    readable=output/"brand-specification.md";readable.write_text("\n".join(lines)+"\n",encoding="utf-8");files.append({"path":readable.name,"filename":readable.name,"kind":"brand-specification","contentType":"text/markdown"})
    dump_json(output/"output-manifest.json",{"files":files,"warnings":spec["warnings"]})


def pdf_previews(
    pdf_path: Path,
    output: Path,
    prefix: str,
    *,
    editorial: bool = False,
    maximum_bytes: int | None = None,
) -> list[dict[str, str]]:
    if maximum_bytes is not None and maximum_bytes <= 0:
        raise PreviewBudgetError("No campaign output budget remains for previews")
    document=pdfium.PdfDocument(str(pdf_path));files=[]
    try:
        if editorial:
            preview_pixel_budget = 3300 if len(document) <= 6 else 2400
            max_dimension = min(1600, round(preview_pixel_budget / math.sqrt(len(document))))
        else:
            max_dimension = 1600
        while True:
            files=[]
            total_bytes=0
            for index in range(len(document)):
                page=document[index];width,height=float(page.get_width()),float(page.get_height());scale=min(2.0,max_dimension/max(width,height,1));require(max(1,math.ceil(width*scale))*max(1,math.ceil(height*scale))<=MAX_PDF_PREVIEW_PIXELS,"PDF preview exceeds the rendering pixel limit");image=page.render(scale=scale).to_pil().convert("RGB");page.close()
                filename=f"{prefix}-page-{index+1}.png" if len(document)>1 else f"{prefix}.png";image.save(output/filename,"PNG",optimize=True)
                total_bytes += (output/filename).stat().st_size
                files.append({"path":filename,"filename":filename,"kind":"preview","contentType":"image/png"})
            if maximum_bytes is None or total_bytes <= maximum_bytes:
                break
            reduced = max(160, math.floor(max_dimension * math.sqrt(maximum_bytes / total_bytes) * 0.94))
            if reduced >= max_dimension:
                raise PreviewBudgetError("Generated previews exceed the output processing limit")
            max_dimension = reduced
    finally:document.close()
    return files


def render_campaign(payload_path: Path, manifest_path: Path, copy_path: Path, output: Path) -> None:
    payload=load_json(payload_path);manifest=load_json(manifest_path);copy=load_json(copy_path);spec=payload["brandSpec"];validate_spec(spec)
    required={"headline","description","features","socialCaptions","approvalEmail"};require(isinstance(copy,dict) and required<=set(copy),"Campaign copy is incomplete");require(isinstance(copy["features"],list) and isinstance(copy["socialCaptions"],list),"Campaign copy arrays are invalid")
    warnings:list[str]=[];fonts=Fonts(spec,manifest,warnings);output.mkdir(parents=True,exist_ok=True)
    files=[]
    ordered_photos(payload,manifest)
    ber=property_facts(payload).get("ber");
    if not isinstance(ber,dict) or (ber.get("exempt") is not True and any(not ber.get(field) for field in ("rating","number","epi","issueDate"))):warnings.append("BER information is incomplete; generated files are drafts and must not be approved.")
    operations=[("property-brochure.pdf","brochure","application/pdf",lambda p:campaign_brochure(p,payload,manifest,copy,fonts,warnings)),("property-brochure.docx","brochure","application/vnd.openxmlformats-officedocument.wordprocessingml.document",lambda p:campaign_docx(p,payload,manifest,copy,fonts,warnings)),("window-card.pdf","window-card","application/pdf",lambda p:window_card(p,payload,manifest,copy,fonts,warnings)),("social-square.png","social","image/png",lambda p:social_image(p,payload,manifest,copy,fonts,"socialSquare",warnings)),("social-portrait.png","social","image/png",lambda p:social_image(p,payload,manifest,copy,fonts,"socialPortrait",warnings))]
    for filename,kind,mime,operation in operations:operation(output/filename);files.append({"path":filename,"filename":filename,"kind":kind,"contentType":mime})
    editorial = layout_set(spec, property_facts(payload))["brochure"].get("template") == "editorial-a4"
    text_files=[("listing-copy.json","listing-copy","application/json",json.dumps(copy,ensure_ascii=False,indent=2)),("social-captions.txt","social-copy","text/plain","\n\n".join(map(str,copy["socialCaptions"]))+"\n"),("approval-email.txt","approval-email","text/plain",str(copy["approvalEmail"])+"\n")]
    if editorial:
        files.extend(pdf_previews(output/"window-card.pdf",output,"window-card-preview"))
        brochure = output / "property-brochure.pdf"
        fixed_bytes = sum((output / item["path"]).stat().st_size for item in files if item["path"] != brochure.name)
        fixed_bytes += sum(len(value.encode("utf-8")) for _, _, _, value in text_files)
        for compact in (False, True):
            if compact:
                editorial_brochure(brochure, payload, manifest, copy, fonts, [], compact=True)
                warnings.append("Brochure images were downsampled to keep the complete Editorial A4 pack within the output limit.")
            preview_budget = EDITORIAL_OUTPUT_TARGET_BYTES - fixed_bytes - brochure.stat().st_size
            try:
                previews = pdf_previews(brochure, output, "brochure-preview", editorial=True, maximum_bytes=preview_budget)
            except PreviewBudgetError:
                if compact:
                    raise ValueError("Editorial campaign exceeds the 20 MiB output limit. Select fewer photos or floor plans, or reduce the approved output dimensions.") from None
            else:
                files.extend(previews)
                break
    else:
        files.extend(pdf_previews(output/"property-brochure.pdf",output,"brochure-preview"))
        files.extend(pdf_previews(output/"window-card.pdf",output,"window-card-preview"))
    for filename,kind,mime,value in text_files:(output/filename).write_text(value,encoding="utf-8");files.append({"path":filename,"filename":filename,"kind":kind,"contentType":mime})
    if editorial:
        require(sum((output/item["path"]).stat().st_size for item in files) <= MAX_GENERATED_OUTPUT_BYTES, "Generated files exceed the output processing limit")
    dump_json(output/"output-manifest.json",{"files":files,"warnings":warnings})


def main() -> int:
    parser=argparse.ArgumentParser();commands=parser.add_subparsers(dest="command",required=True)
    brand=commands.add_parser("brand-samples");brand.add_argument("spec");brand.add_argument("manifest");brand.add_argument("output")
    campaign=commands.add_parser("campaign");campaign.add_argument("payload");campaign.add_argument("manifest");campaign.add_argument("copy");campaign.add_argument("output")
    args=parser.parse_args()
    try:
        if args.command=="brand-samples":render_brand(Path(args.spec),Path(args.manifest),Path(args.output))
        else:render_campaign(Path(args.payload),Path(args.manifest),Path(args.copy),Path(args.output))
        return 0
    except Exception as error:
        print(json.dumps({"error":str(error)[:1000]}),file=sys.stderr);return 1


if __name__=="__main__":raise SystemExit(main())

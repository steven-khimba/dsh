#!/usr/bin/env python3
"""Bounded extraction and deterministic rendering for the estate runtime."""

from __future__ import annotations

import argparse
import io
import json
import logging
import math
import re
import sys
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any

import pdfplumber
import pypdfium2 as pdfium
from docx import Document
from fontTools.ttLib import TTFont
from json_io import dump_json, load_json
from lxml import etree
from PIL import Image, ImageOps
from pypdf import PdfReader

MAX_TEXT_CHARS = 250_000
MAX_PDF_PAGES = 80
MAX_DOCX_ENTRIES = 4_000
MAX_DOCX_UNCOMPRESSED = 250 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
MAX_PDF_PAGE_POINTS = 14_400
MAX_PDF_PREVIEW_PIXELS = 4_000_000
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

logger = logging.getLogger(__name__)

def safe_name(value: str) -> str:
    value = re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip(".-")
    return value[:120] or "asset"


def rgb_hex(rgb: tuple[int, int, int]) -> str:
    return "#{:02X}{:02X}{:02X}".format(*rgb)


def dominant_colours(image: Image.Image, count: int = 8) -> list[str]:
    rgb = image.convert("RGB")
    rgb.thumbnail((240, 240))
    quantised = rgb.quantize(colors=count, method=Image.Quantize.MEDIANCUT).convert("RGB")
    values = Counter(quantised.getdata())
    return [rgb_hex(colour) for colour, _ in values.most_common(count)]


def thumbnail(image: Image.Image, path: Path, max_size: tuple[int, int] = (1400, 1400)) -> None:
    copy = ImageOps.exif_transpose(image).convert("RGB")
    copy.thumbnail(max_size, Image.Resampling.LANCZOS)
    copy.save(path, "JPEG", quality=82, optimize=True)


def inspect_image(path: Path, preview_dir: Path) -> dict[str, Any]:
    with Image.open(path) as image:
        if image.width * image.height > MAX_IMAGE_PIXELS:
            raise ValueError("Image dimensions exceed the processing limit")
        preview = preview_dir / f"{safe_name(path.stem)}.jpg"
        thumbnail(image, preview)
        return {
            "width": image.width, "height": image.height, "mode": image.mode,
            "colours": dominant_colours(image), "preview": preview.name,
            "text": "", "textEvidenceAvailable": False,
            "evidenceLimitation": "This image has no machine-readable text. OCR is not available in this runtime.",
        }


def inspect_pdf(path: Path, preview_dir: Path) -> dict[str, Any]:
    text_parts: list[str] = []
    page_texts: list[dict[str, Any]] = []
    page_sizes: list[dict[str, float]] = []
    with pdfplumber.open(path) as pdf:
        if len(pdf.pages) > MAX_PDF_PAGES:
            raise ValueError("PDF has too many pages")
        for page_number, page in enumerate(pdf.pages, start=1):
            width, height = float(page.width), float(page.height)
            if not (10 <= width <= MAX_PDF_PAGE_POINTS and 10 <= height <= MAX_PDF_PAGE_POINTS):
                raise ValueError("PDF page dimensions exceed the processing limit")
            page_sizes.append({"widthPt": round(page.width, 2), "heightPt": round(page.height, 2)})
            page_text = page.extract_text() or ""
            remaining = max(0, MAX_TEXT_CHARS - sum(map(len, text_parts)))
            included = page_text[:remaining]
            text_parts.append(included)
            page_texts.append({"page": page_number, "text": included, "textEvidenceAvailable": bool(page_text.strip())})
    document = pdfium.PdfDocument(str(path))
    previews: list[str] = []
    try:
        for number in range(min(len(document), 6)):
            page = document[number]
            try:
                width, height = float(page.get_width()), float(page.get_height())
                scale = min(2.0, 1400 / max(width, height, 1))
                pixel_width, pixel_height = max(1, math.ceil(width * scale)), max(1, math.ceil(height * scale))
                if pixel_width * pixel_height > MAX_PDF_PREVIEW_PIXELS:
                    raise ValueError("PDF preview exceeds the rendering pixel limit")
                rendered = page.render(scale=scale).to_pil()
                preview = preview_dir / f"{safe_name(path.stem)}-page-{number + 1}.jpg"
                thumbnail(rendered, preview)
                previews.append(preview.name)
            finally:
                page.close()
    finally:
        document.close()
    text = "\n".join(text_parts)[:MAX_TEXT_CHARS]
    unavailable_pages = [item["page"] for item in page_texts if not item["textEvidenceAvailable"]]
    return {
        "pages": len(page_sizes), "pageSizes": page_sizes, "pageTexts": page_texts,
        "text": text, "previews": previews, "textEvidenceAvailable": bool(text.strip()),
        "unavailableTextPages": unavailable_pages,
        "evidenceLimitation": "This PDF has no machine-readable text. OCR is not available in this runtime." if not text.strip() else None,
    }


def inspect_docx(path: Path, preview_dir: Path) -> dict[str, Any]:
    with zipfile.ZipFile(path) as archive:
        infos = archive.infolist()
        if len(infos) > MAX_DOCX_ENTRIES or sum(item.file_size for item in infos) > MAX_DOCX_UNCOMPRESSED:
            raise ValueError("DOCX archive exceeds the processing limit")
        for item in infos:
            normal = Path(item.filename)
            if normal.is_absolute() or ".." in normal.parts:
                raise ValueError("DOCX contains an unsafe archive path")
    document = Document(path)
    text_blocks: list[str] = []
    for block in document.iter_inner_content():
        if hasattr(block, "rows"):
            for row in block.rows:
                values = [" ".join(cell.text.split()) for cell in row.cells]
                if any(values):
                    text_blocks.append(" | ".join(values))
        elif block.text.strip():
            text_blocks.append(block.text)
    styles = []
    for style in document.styles:
        if style.type == 1 and style.font:
            styles.append({
                "name": style.name,
                "font": style.font.name,
                "sizePt": round(style.font.size.pt, 2) if style.font.size else None,
                "bold": style.font.bold,
                "italic": style.font.italic,
            })
    media: list[dict[str, Any]] = []
    with zipfile.ZipFile(path) as archive:
        media_infos = [info for info in archive.infolist() if info.filename.startswith("word/media/")][:20]
        for info in media_infos:
            if info.file_size > 25 * 1024 * 1024:
                logger.warning("Skipping oversized DOCX media entry %s (%s bytes)", info.filename, info.file_size)
                continue
            data = archive.read(info.filename)
            if len(data) > 25 * 1024 * 1024:
                logger.warning("Skipping oversized DOCX media entry %s (%s bytes)", info.filename, len(data))
                continue
            try:
                with Image.open(io.BytesIO(data)) as image:
                    preview = preview_dir / f"{safe_name(path.stem)}-{safe_name(Path(info.filename).name)}.jpg"
                    thumbnail(image, preview)
                    media.append({"name": Path(info.filename).name, "width": image.width, "height": image.height, "preview": preview.name})
            except (OSError, SyntaxError, ValueError) as error:
                logger.warning("Skipping unreadable DOCX media entry %s: %s", info.filename, error)
    text = "\n".join(text_blocks)[:MAX_TEXT_CHARS]
    return {
        "text": text, "styles": styles[:100], "embeddedImages": media,
        "textEvidenceAvailable": bool(text.strip()),
        "evidenceLimitation": "This DOCX has no machine-readable paragraph or table text. OCR is not available in this runtime." if not text.strip() else None,
    }


def inspect_svg(path: Path) -> dict[str, Any]:
    if path.stat().st_size > 5 * 1024 * 1024:
        raise ValueError("SVG exceeds the processing limit")
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        huge_tree=False,
        remove_comments=True,
        remove_pis=True,
    )
    root = etree.parse(str(path), parser).getroot()
    forbidden = {"script", "foreignObject", "iframe", "object", "embed", "image", "use"}
    colours: Counter[str] = Counter()
    text: list[str] = []
    for element in root.iter():
        if not isinstance(element.tag, str):
            continue
        local = etree.QName(element).localname
        if local in forbidden:
            raise ValueError(f"SVG feature {local} is not supported")
        if local == "style":
            css = element.text or ""
            low = css.lower()
            if "@import" in low or "url(" in low or re.search(r"(?:https?|file|data):", low):
                raise ValueError("SVG embedded styles must not reference external resources")
            for match in re.findall(r"#([0-9a-fA-F]{6})", css):
                colours[f"#{match.upper()}"] += 1
        for attr, value in element.attrib.items():
            low = value.lower().strip()
            if "url(" in low or low.startswith(("http:", "https:", "file:", "data:")) or etree.QName(attr).localname in {"href", "src"}:
                raise ValueError("SVG external references are not supported")
            for match in re.findall(r"#[0-9a-fA-F]{6}", value):
                colours[match.upper()] += 1
        if local == "text" and element.text:
            text.append(element.text)
    return {
        "viewBox": root.attrib.get("viewBox"), "width": root.attrib.get("width"), "height": root.attrib.get("height"),
        "colours": [colour for colour, _ in colours.most_common(12)], "text": " ".join(text)[:20_000],
    }


def inspect_font(path: Path) -> dict[str, Any]:
    if path.stat().st_size > 20 * 1024 * 1024:
        raise ValueError("Font exceeds the processing limit")
    font = TTFont(str(path), lazy=True, recalcBBoxes=False, recalcTimestamp=False)
    names: dict[int, str] = {}
    try:
        for record in font["name"].names:
            if record.nameID in {1, 2, 4, 6} and record.nameID not in names:
                try:
                    names[record.nameID] = record.toUnicode()[:200]
                except Exception as error:
                    logger.warning("Skipping unreadable font name record %s in %s: %s", record.nameID, path, error)
    finally:
        font.close()
    return {"family": names.get(1), "subfamily": names.get(2), "fullName": names.get(4), "postscriptName": names.get(6)}


def extract(manifest_path: Path, output_dir: Path) -> None:
    manifest = load_json(manifest_path)
    preview_dir = output_dir / "previews"
    preview_dir.mkdir(parents=True, exist_ok=True)
    findings: list[dict[str, Any]] = []
    for asset in manifest["assets"]:
        path = Path(asset["path"])
        mime = asset["contentType"]
        result: dict[str, Any] = {"assetId": asset["id"], "filename": asset["filename"], "kind": asset["kind"], "contentType": mime}
        try:
            if mime == "application/pdf": result["extraction"] = inspect_pdf(path, preview_dir)
            elif mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document": result["extraction"] = inspect_docx(path, preview_dir)
            elif mime in {"image/png", "image/jpeg"}: result["extraction"] = inspect_image(path, preview_dir)
            elif mime == "image/svg+xml": result["extraction"] = inspect_svg(path)
            elif mime.startswith("font/"): result["extraction"] = inspect_font(path)
            elif mime == "text/plain" and asset["kind"] == "transcript":
                result["extraction"] = {"text": path.read_text(encoding="utf-8")}
            else: raise ValueError("Unsupported content type")
            result["status"] = "extracted"
        except Exception as error:
            result["status"] = "rejected"
            result["error"] = str(error)[:400]
        findings.append(result)
    dump_json(output_dir / "extraction.json", {"assets": findings})


def validate_pdf(path: Path) -> None:
    reader = PdfReader(path, strict=True)
    if not reader.pages:
        raise ValueError("Generated PDF has no pages")
    for page in reader.pages:
        width = float(page.mediabox.width)
        height = float(page.mediabox.height)
        if not (math.isfinite(width) and math.isfinite(height) and width > 0 and height > 0):
            raise ValueError("Generated PDF has invalid page geometry")
    document = pdfium.PdfDocument(str(path))
    try:
        if len(document) != len(reader.pages):
            raise ValueError("Generated PDF page structure is inconsistent")
    finally:
        document.close()


def validate_docx(path: Path) -> None:
    with zipfile.ZipFile(path) as archive:
        required = {"[Content_Types].xml", "word/document.xml"}
        if not required.issubset(archive.namelist()):
            raise ValueError("Generated DOCX is missing required document parts")
        corrupt = archive.testzip()
        if corrupt is not None:
            raise ValueError(f"Generated DOCX contains a corrupt part: {corrupt}")
    Document(path)


def validate_image(path: Path, expected_format: str) -> None:
    with Image.open(path) as image:
        if image.format != expected_format:
            raise ValueError(f"Generated image is not a valid {expected_format} file")
        width, height = image.size
        if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
            raise ValueError("Generated image dimensions exceed the processing limit")
        image.verify()
    with Image.open(path) as image:
        image.load()


def validate_outputs(output_dir: Path) -> None:
    manifest = load_json(output_dir / "output-manifest.json")
    files = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(files, list) or not files:
        raise ValueError("Generated output manifest is empty or invalid")
    seen: set[str] = set()
    for item in files:
        if not isinstance(item, dict):
            raise ValueError("Generated output manifest contains an invalid entry")
        relative = item.get("path")
        content_type = item.get("contentType")
        if not isinstance(relative, str) or relative in {".", ".."} or re.fullmatch(r"[A-Za-z0-9._-]+", relative) is None:
            raise ValueError("Generated output manifest contains an unsafe path")
        if relative in seen:
            raise ValueError("Generated output manifest contains a duplicate path")
        seen.add(relative)
        path = output_dir / relative
        if not path.is_file():
            raise ValueError(f"Generated output is missing: {relative}")
        if content_type == "application/pdf":
            validate_pdf(path)
        elif content_type == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            validate_docx(path)
        elif content_type == "image/png":
            validate_image(path, "PNG")
        elif content_type == "image/jpeg":
            validate_image(path, "JPEG")
        elif content_type == "application/json":
            load_json(path)
        elif content_type in {"text/plain", "text/markdown"}:
            path.read_text(encoding="utf-8")
        else:
            raise ValueError(f"Generated output has an unsupported content type: {content_type}")



def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["extract", "validate-outputs"])
    parser.add_argument("manifest")
    parser.add_argument("output", nargs="?")
    args = parser.parse_args()
    try:
        if args.command == "extract":
            if args.output is None:
                parser.error("extract requires an output directory")
            extract(Path(args.manifest), Path(args.output))
        else:
            if args.output is not None:
                parser.error("validate-outputs accepts only an output directory")
            validate_outputs(Path(args.manifest))
        return 0
    except Exception as error:
        print(json.dumps({"error": str(error)[:500]}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

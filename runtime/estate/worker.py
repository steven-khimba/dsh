#!/usr/bin/env python3
"""Bounded extraction and deterministic rendering for the estate runtime."""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import sys
import zipfile
from collections import Counter
from contextlib import suppress
from pathlib import Path
from typing import Any

import pdfplumber
import pypdfium2 as pdfium
from docx import Document
from fontTools.ttLib import TTFont
from lxml import etree
from PIL import Image, ImageOps

MAX_TEXT_CHARS = 250_000
MAX_PDF_PAGES = 80
MAX_DOCX_ENTRIES = 4_000
MAX_DOCX_UNCOMPRESSED = 250 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
MAX_PDF_PAGE_POINTS = 14_400
MAX_PDF_PREVIEW_PIXELS = 4_000_000
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

def read_json(path: Path) -> Any:
    with path.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, ensure_ascii=True, indent=2), encoding="utf-8")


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
    for number in range(min(len(document), 6)):
        page = document[number]
        width, height = float(page.get_width()), float(page.get_height())
        scale = min(2.0, 1400 / max(width, height, 1))
        pixel_width, pixel_height = max(1, math.ceil(width * scale)), max(1, math.ceil(height * scale))
        if pixel_width * pixel_height > MAX_PDF_PREVIEW_PIXELS:
            raise ValueError("PDF preview exceeds the rendering pixel limit")
        rendered = page.render(scale=scale).to_pil()
        preview = preview_dir / f"{safe_name(path.stem)}-page-{number + 1}.jpg"
        thumbnail(rendered, preview)
        previews.append(preview.name)
        page.close()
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
        for name in [name for name in archive.namelist() if name.startswith("word/media/")][:20]:
            data = archive.read(name)
            if len(data) > 25 * 1024 * 1024:
                continue
            with suppress(Exception), Image.open(io.BytesIO(data)) as image:
                preview = preview_dir / f"{safe_name(path.stem)}-{safe_name(Path(name).name)}.jpg"
                thumbnail(image, preview)
                media.append({"name": Path(name).name, "width": image.width, "height": image.height, "preview": preview.name})
    text = "\n".join(text_blocks)[:MAX_TEXT_CHARS]
    return {
        "text": text, "styles": styles[:100], "embeddedImages": media,
        "textEvidenceAvailable": bool(text.strip()),
        "evidenceLimitation": "This DOCX has no machine-readable paragraph or table text. OCR is not available in this runtime." if not text.strip() else None,
    }


def inspect_svg(path: Path) -> dict[str, Any]:
    if path.stat().st_size > 5 * 1024 * 1024:
        raise ValueError("SVG exceeds the processing limit")
    parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False)
    root = etree.parse(str(path), parser).getroot()
    forbidden = {"script", "foreignObject", "iframe", "object", "embed", "image", "use"}
    colours: Counter[str] = Counter()
    text: list[str] = []
    for element in root.iter():
        local = etree.QName(element).localname
        if local in forbidden:
            raise ValueError(f"SVG feature {local} is not supported")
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
    for record in font["name"].names:
        if record.nameID in {1, 2, 4, 6} and record.nameID not in names:
            with suppress(Exception):
                names[record.nameID] = record.toUnicode()[:200]
    font.close()
    return {"family": names.get(1), "subfamily": names.get(2), "fullName": names.get(4), "postscriptName": names.get(6)}


def extract(manifest_path: Path, output_dir: Path) -> None:
    manifest = read_json(manifest_path)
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
            else: raise ValueError("Unsupported content type")
            result["status"] = "extracted"
        except Exception as error:
            result["status"] = "rejected"
            result["error"] = str(error)[:400]
        findings.append(result)
    write_json(output_dir / "extraction.json", {"assets": findings})



def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["extract"])
    parser.add_argument("manifest")
    parser.add_argument("output")
    args = parser.parse_args()
    try:
        extract(Path(args.manifest), Path(args.output))
        return 0
    except Exception as error:
        print(json.dumps({"error": str(error)[:500]}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

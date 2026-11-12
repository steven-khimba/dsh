"""Render the repository-owned A4 brochure template with job-scoped assets."""

from __future__ import annotations

import base64
import copy
from pathlib import Path
from typing import Any

from jinja2 import Environment, FileSystemLoader

TEMPLATES = Path(__file__).resolve().parent / "templates"
ASSET_ORIGIN = "https://brochure.invalid/"


class EditorialBrochure:
    def __init__(self, *, standalone: bool = False):
        self.standalone = standalone
        self.assets: dict[str, tuple[bytes, str]] = {}

    def asset(self, data: bytes, mime_type: str) -> str:
        if self.standalone:
            encoded = base64.b64encode(data).decode("ascii")
            url = f"data:{mime_type};base64,{encoded}"
        else:
            url = f"{ASSET_ORIGIN}{len(self.assets)}"
        self.assets[url] = data, mime_type
        return url

    def file(self, path: Path, mime_type: str) -> str:
        return self.asset(path.read_bytes(), mime_type)

    def fetch(self, url: str) -> Any:
        from weasyprint.urls import URLFetcherResponse

        if url not in self.assets:
            raise ValueError("Brochure resources must be supplied by the renderer")
        data, mime_type = self.assets[url]
        return URLFetcherResponse(url, body=data, headers={"Content-Type": mime_type})

    @staticmethod
    def _template():
        return Environment(
            loader=FileSystemLoader(TEMPLATES),
            autoescape=True,
            trim_blocks=True,
            lstrip_blocks=True,
        ).get_template("editorial-a4.html")

    @staticmethod
    def _cover_copy_fits(document: Any) -> bool:
        """Return whether the absolutely positioned cover copy stays on page."""
        page = document.pages[0]
        page_box = page._page_box
        # Keep copy above the page number and printer-safe lower edge.
        maximum_bottom = page_box.height - (24 * 96 / 72)
        stack = [page_box]
        while stack:
            box = stack.pop()
            element = getattr(box, "element", None)
            classes = element.get("class", "").split() if element is not None else []
            if "cover-copy" in classes:
                return box.position_y + box.height <= maximum_bottom
            stack.extend(getattr(box, "children", ()))
        raise ValueError("Editorial cover copy could not be measured")

    def _fit_cover_intro(self, template: Any, context: dict[str, Any], font_config: Any) -> None:
        from weasyprint import HTML

        pages = context.get("pages")
        if not pages or pages[0].get("kind") != "cover":
            return
        cover = pages[0]
        original = str(cover.get("intro") or "")

        def candidate(length: int) -> str:
            if length >= len(original):
                return original
            prefix = original[:max(0, length - 1)]
            prefix = prefix.rsplit(" ", 1)[0] or prefix
            return prefix.rstrip() + "…" if prefix else ""

        def fits(value: str) -> bool:
            fit_context = copy.deepcopy(context)
            fit_context["pages"] = [fit_context["pages"][0]]
            fit_context["pages"][0]["intro"] = value
            fit_context["details"] = None
            markup = template.render(fit_context)
            document = HTML(string=markup, url_fetcher=self.fetch).render(font_config=font_config)
            return len(document.pages) == 1 and self._cover_copy_fits(document)

        if fits(original):
            return
        if not fits(""):
            raise ValueError("Campaign cover copy does not fit the approved brochure layout")
        low, high = 0, len(original)
        while low < high:
            middle = (low + high + 1) // 2
            if fits(candidate(middle)):
                low = middle
            else:
                high = middle - 1
        cover["intro"] = candidate(low)

    def render(self, path: Path, context: dict[str, Any], html_path: Path | None = None) -> None:
        from weasyprint import HTML
        from weasyprint.text.fonts import FontConfiguration

        template = self._template()
        font_config = FontConfiguration()
        self._fit_cover_intro(template, context, font_config)
        markup = template.render(context)
        document = HTML(string=markup, url_fetcher=self.fetch).render(font_config=font_config)
        if not self._cover_copy_fits(document):
            raise ValueError("Campaign cover copy does not fit the approved brochure layout")
        minimum_pages = len(context["pages"]) + int(bool(context.get("details")))
        if len(document.pages) < minimum_pages or (not context.get("details") and len(document.pages) != minimum_pages):
            raise ValueError("Brochure content does not fit the approved layout")
        document.write_pdf(path, optimize_images=False)
        if html_path is not None:
            html_path.write_text(markup, encoding="utf-8")

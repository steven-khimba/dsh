import json
import os
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import render
import worker
from docx import Document
from docx.oxml.ns import qn
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageStat
from pypdf import PdfReader, PdfWriter
from pypdf.errors import PdfReadError
from reportlab.pdfgen import canvas as pdf_canvas


def spec():
    print_set = {
        "brochure": {"width": 210, "height": 297, "unit": "mm", "orientation": "portrait", "heroRatio": 0.48},
        "windowCard": {"width": 420, "height": 297, "unit": "mm", "orientation": "landscape", "heroRatio": 0.6},
        "socialSquare": {"width": 1080, "height": 1080, "unit": "px", "orientation": "square", "heroRatio": 0.65},
        "socialPortrait": {"width": 1080, "height": 1350, "unit": "px", "orientation": "portrait", "heroRatio": 0.65},
    }
    letting_set = json.loads(json.dumps(print_set))
    letting_set["socialSquare"] = {"width": 1000, "height": 1000, "unit": "px", "orientation": "square", "heroRatio": 0.62}
    return {
        "schemaVersion": 1, "agencyName": "Test Agency", "confidence": 0.9,
        "colours": {"primary": "#17324D", "secondary": "#52718D", "accent": "#D6A84B", "background": "#FFFFFF", "text": "#1F252B", "muted": "#DDE5EC"},
        "typography": {"heading": {"family": "DejaVu Sans", "fallbacks": ["Arial", "sans-serif"], "weight": 700}, "body": {"family": "DejaVu Sans", "fallbacks": ["Arial", "sans-serif"], "weight": 400}},
        "logos": {"primaryAssetId": "logo", "darkAssetId": None, "minimumWidthPx": 120, "clearSpaceRatio": 0.2, "placement": "top-left"},
        "spacing": {"unitPx": 8, "pageMarginsMm": [15, 17, 16, 17], "gridColumns": 12, "gutterMm": 5},
        "layouts": {"sales": print_set, "lettings": letting_set},
        "imagery": {"crop": "centre", "cornerRadiusPx": 8, "overlayOpacity": 0.68},
        "content": {"tone": "Clear and factual", "featureStyle": "bullets", "prohibitedClaims": ["Unverified claims"]},
        "footer": {"showLicenceNumber": True, "alignment": "centre", "contactLines": ["01 555 0100", "PSRA 001234"]},
        "ber": {"placement": "details", "minimumWidthMm": 30, "background": "#FFFFFF"},
        "evidence": [{"assetId": "logo", "rule": "Primary logo", "status": "observed", "detail": "Uploaded logo."}], "warnings": [],
    }


def confirmed_sale_property():
    return {
        "address": "10 Test Street",
        "marketingType": "sale",
        "price": 475000,
        "factsStatus": "confirmed",
        "facts": {"berExempt": True, "berExemptionReason": "Test"},
    }


class EstateRuntimeTest(unittest.TestCase):
    def test_property_category_and_auction_are_confirmed_campaign_context(self):
        payload = {"property": {
            "address": "10 Test Street", "marketingType": "sale", "category": "farm", "isAuction": True,
            "factsStatus": "confirmed", "facts": {"category": "commercial", "isAuction": False},
        }}
        facts = render.property_facts(payload)
        self.assertEqual(facts["category"], "farm")
        self.assertIs(facts["isAuction"], True)
        self.assertEqual(render.category_heading(facts), "Farm")
        self.assertEqual(render.transaction_method(facts), "For auction")
        configured = spec()
        self.assertIs(render.layout_set(configured, facts), configured["layouts"]["sales"])

        letting = render.property_facts({"property": {"marketingType": "letting", "category": "commercial", "isAuction": False}})
        self.assertEqual(render.category_heading(letting), "Commercial letting")
        self.assertEqual(render.transaction_method(letting), "To let")
        self.assertIs(render.layout_set(configured, letting), configured["layouts"]["lettings"])

        with self.assertRaisesRegex(ValueError, "Only a property for sale"):
            render.property_facts({"property": {"marketingType": "letting", "category": "residential", "isAuction": True}})
        with self.assertRaisesRegex(ValueError, "category is invalid"):
            render.property_facts({"property": {"marketingType": "sale", "category": "office", "isAuction": False}})

    def test_facts_status_parity_with_server_confirmed_facts(self):
        # Shared-shaped fixture mirroring server.mjs confirmedFacts(): only a
        # globally confirmed snapshot may contribute price/qualifier/bedrooms/
        # bathrooms (top-level or via facts). Address/marketingType always pass.
        def shared_property(facts_status):
            return {
                "address": "10 Test Street", "marketingType": "sale",
                "price": 475000, "priceQualifier": "Guide price", "bedrooms": 3, "bathrooms": 2,
                "factsStatus": facts_status,
                "facts": {
                    "plainFact": "plain",
                    "confirmedAnnotated": {"value": "confirmed-value", "status": "confirmed"},
                    "proposedAnnotated": {"value": "proposed-value", "status": "proposed"},
                    "valueOnly": {"value": "not-annotated"},
                },
            }

        for status in ("draft", "proposed", "unconfirmed", None):
            with self.subTest(factsStatus=status):
                prop = shared_property(status)
                if status is None:
                    del prop["factsStatus"]
                raw_facts = render.property_facts({"property": prop})
                for key in ("price", "priceQualifier", "bedrooms", "bathrooms",
                            "plainFact", "confirmedAnnotated", "proposedAnnotated", "valueOnly"):
                    self.assertNotIn(key, raw_facts)
                self.assertEqual(raw_facts["address"], "10 Test Street")
                self.assertEqual(raw_facts["marketingType"], "sale")
                self.assertEqual(raw_facts["transactionType"], "sale")
                self.assertEqual(render.display_price(raw_facts), "Price on application")

        confirmed = render.property_facts({"property": shared_property("confirmed")})
        self.assertEqual(confirmed["price"], 475000)
        self.assertEqual(confirmed["priceQualifier"], "Guide price")
        self.assertEqual(confirmed["bedrooms"], 3)
        self.assertEqual(confirmed["bathrooms"], 2)
        self.assertEqual(confirmed["plainFact"], "plain")
        self.assertEqual(confirmed["confirmedAnnotated"], "confirmed-value")
        self.assertNotIn("proposedAnnotated", confirmed)
        # An object without both status and value is not annotated in JS either.
        self.assertEqual(confirmed["valueOnly"], {"value": "not-annotated"})

        override = shared_property("confirmed")
        override["facts"] = {"price": {"value": 470000, "status": "confirmed"}}
        self.assertEqual(render.property_facts({"property": override})["price"], 470000)

        letting = render.property_facts({"property": {
            "address": "10 Test Street", "marketingType": "letting", "price": 2400,
            "factsStatus": "draft", "facts": {},
        }})
        self.assertNotIn("price", letting)
        self.assertNotIn("rent", letting)

    def test_ber_scale_uses_shared_manifest_like_javascript(self):
        manifest = json.loads((render.ROOT / "ber-artwork.json").read_text(encoding="utf-8"))
        server_source = (render.ROOT / "server.mjs").read_text(encoding="utf-8")
        self.assertIn("ber-artwork.json", server_source)
        self.assertIn("issuedOnOrAfter", server_source)
        self.assertNotIn("2026-05-24", server_source)
        self.assertEqual(
            set(manifest["scales"]["new"]["ratings"]),
            {"A0", "A", "B", "C", "D", "E", "F", "G"},
        )
        self.assertEqual(
            set(manifest["scales"]["old"]["ratings"]),
            {"A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3", "D1", "D2", "E1", "E2", "F", "G"},
        )
        for rating, issue_date, filename in (
            ("A0", "2026-05-24", "new-a0.png"),
            ("B", "2026-06-01", "new-b.png"),
            ("A1", "2026-05-23", "old-a1.png"),
            ("G", "2025-01-01", "old-g.png"),
        ):
            with self.subTest(rating=rating, issueDate=issue_date):
                self.assertEqual(
                    render.ber_artwork({"rating": rating, "issueDate": issue_date}).name,
                    filename,
                )
        for rating, issue_date in (("A0", "2026-05-23"), ("A1", "2026-05-24"), ("D1", "2026-05-24")):
            with self.subTest(rating=rating, issueDate=issue_date), self.assertRaisesRegex(ValueError, "rating is invalid"):
                render.ber_artwork({"rating": rating, "issueDate": issue_date})

    def test_generated_output_validation_rejects_dot_paths(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder)
            for bad in (".", ".."):
                with self.subTest(path=bad):
                    (output / "output-manifest.json").write_text(json.dumps({"files": [{
                        "path": bad, "filename": bad, "kind": "brochure", "contentType": "application/pdf",
                    }]}), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, "unsafe path"):
                        worker.validate_outputs(output)

    def test_docx_media_over_25mib_is_skipped_without_preview(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            previews = root / "previews"
            previews.mkdir()
            path = root / "particulars.docx"
            document = Document()
            document.add_paragraph("Confirmed oversized media text")
            document.save(path)
            with zipfile.ZipFile(path, "a", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("word/media/huge.png", b"\0" * (25 * 1024 * 1024 + 1))
            result = worker.inspect_docx(path, previews)
            self.assertIn("Confirmed oversized media text", result["text"])
            self.assertEqual(result["embeddedImages"], [])
            self.assertEqual(list(previews.glob("*huge*")), [])

    def test_font_parsing_is_cached_by_path(self):
        candidates = [Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
                      Path("/System/Library/Fonts/Supplemental/Arial.ttf")]
        source = next((item for item in candidates if item.exists()), None)
        if source is None:
            self.skipTest("No test font installed")
        render.font_weight.cache_clear()
        self.assertEqual(render.font_weight(source), render.font_weight(source))
        info = render.font_weight.cache_info()
        self.assertEqual(info.misses, 1)
        self.assertEqual(info.hits, 1)

    def test_crm_brochure_photo_order_is_brochure_only(self):
        manifest = {"assets": [
            {"id": "gallery-a", "kind": "photo", "contentType": "image/png"},
            {"id": "document", "kind": "photo", "contentType": "image/png"},
            {"id": "gallery-b", "kind": "photo", "contentType": "image/png"},
        ]}
        payload = {
            "photoOrder": ["document", "gallery-a", "gallery-b"],
            "brochurePhotoOrder": ["gallery-b", "gallery-a"],
        }
        self.assertEqual(
            [photo["id"] for photo in render.brochure_photos(payload, manifest)],
            ["gallery-b", "gallery-a", "document"],
        )
        self.assertEqual(
            [photo["id"] for photo in render.campaign_photos(payload, manifest)],
            ["document"],
        )
        self.assertEqual(
            [photo["id"] for photo in render.ordered_photos({"photoOrder": ["document"]}, manifest)],
            ["document", "gallery-a", "gallery-b"],
        )

        strict = dict(payload, brochurePhotoSelectionStrict=True)
        self.assertEqual(
            [photo["id"] for photo in render.brochure_photos(strict, manifest)],
            ["gallery-b", "gallery-a"],
        )
        strict_empty = dict(payload, brochurePhotoSelectionStrict=True, brochurePhotoOrder=[])
        self.assertEqual(render.brochure_photos(strict_empty, manifest), [])
        self.assertEqual(
            [photo["id"] for photo in render.campaign_photos(strict_empty, manifest)],
            ["document", "gallery-a", "gallery-b"],
        )
        with self.assertRaisesRegex(ValueError, "requires brochurePhotoOrder"):
            render.brochure_photos({"brochurePhotoSelectionStrict": True}, manifest)

    def test_brochure_photo_labels_are_trimmed_bounded_and_allow_listed(self):
        photos = [{"id": "hero"}, {"id": "bedroom"}]
        self.assertEqual(
            render.brochure_photo_labels(
                {"brochurePhotoLabels": {"hero": "Front elevation", "bedroom": ""}},
                photos,
            ),
            {"hero": "Front elevation"},
        )
        for labels, message in (
            ({"other": "Hidden"}, "unavailable brochure photo"),
            ({"hero": " padded "}, "trimmed"),
            ({"hero": "x" * 181}, "no longer than 180"),
            ({"hero": "Bedroom\u0000one"}, "control characters"),
        ):
            with self.subTest(labels=labels), self.assertRaisesRegex(ValueError, message):
                render.brochure_photo_labels({"brochurePhotoLabels": labels}, photos)

    def test_strict_standard_brochures_render_only_allowed_photos_and_optional_labels(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["logos"]["primaryAssetId"] = None
            assets = []
            for index, asset_id in enumerate(("hero", "bedroom", "excluded")):
                image = root / f"{asset_id}.png"
                Image.new("RGB", (640, 420), (50 + index * 50, 80, 120)).save(image)
                assets.append({"id": asset_id, "kind": "photo", "contentType": "image/png", "path": str(image)})
            hero_label = "Front elevation & entrance <north>"
            bedroom_label = "Bedroom 1 is a double bedroom, 3m \u00d7 3.2m, with one window."
            payload = {
                "brandSpec": configured,
                "brochurePhotoSelectionStrict": True,
                "brochurePhotoOrder": ["bedroom", "hero"],
                "brochurePhotoLabels": {"bedroom": bedroom_label, "hero": hero_label},
                "property": confirmed_sale_property(),
            }
            copy = {"headline": "10 Test Street", "description": "Confirmed description.",
                    "features": [], "socialCaptions": ["Caption"], "approvalEmail": "Review"}
            manifest = {"assets": assets}
            warnings = []
            fonts = render.Fonts(configured, manifest, warnings)

            pdf = root / "strict.pdf"
            with patch.object(render, "draw_pdf_photo", wraps=render.draw_pdf_photo) as draw_photo:
                render.campaign_brochure(pdf, payload, manifest, copy, fonts, warnings)
            rendered = [call.args[1]["id"] for call in draw_photo.call_args_list if call.args[1]]
            self.assertEqual(rendered, ["bedroom", "hero"])
            pdf_text = "\n".join(page.extract_text() for page in PdfReader(pdf).pages)
            self.assertIn(bedroom_label, pdf_text)
            self.assertIn(hero_label, pdf_text)

            docx = root / "strict.docx"
            render.campaign_docx(docx, payload, manifest, copy, fonts, warnings)
            word = Document(docx)
            self.assertEqual(len(word.inline_shapes), 2)
            word_text = "\n".join(
                [paragraph.text for paragraph in word.paragraphs]
                + [paragraph.text for table in word.tables for row in table.rows for cell in row.cells for paragraph in cell.paragraphs]
            )
            self.assertIn(bedroom_label, word_text)
            self.assertIn(hero_label, word_text)

            configured["layouts"]["sales"]["brochure"]["template"] = "editorial-a4"
            editorial = root / "strict-editorial.pdf"
            with patch.object(render, "prepared_image", wraps=render.prepared_image) as prepare:
                render.campaign_brochure(editorial, payload, manifest, copy, fonts, warnings)
            prepared_ids = [call.args[0]["id"] for call in prepare.call_args_list]
            self.assertEqual(prepared_ids, ["bedroom", "hero"])
            editorial_text = "\n".join(page.extract_text() for page in PdfReader(editorial).pages)
            self.assertIn(bedroom_label, editorial_text)
            self.assertIn(hero_label, editorial_text)

    def test_editorial_photo_labels_are_autoescaped(self):
        markup = render.EditorialBrochure._template().render({
            "title": "Test", "agency": "Agency", "pages": [{
                "kind": "cover", "heading": "Residential",
                "hero": {"src": "hero.jpg", "alt": "Hero", "h": 300, "label": "Bedroom <one> & ensuite"},
                "photos": [], "panels": [], "footer": "",
                "title": "Title", "subtitle": "", "intro": "", "summary": "", "price": "", "method": "",
            }],
            "details": None,
        })
        self.assertIn("<figcaption>Bedroom &lt;one&gt; &amp; ensuite</figcaption>", markup)
        self.assertNotIn("<figcaption>Bedroom <one>", markup)

    def test_crm_standard_brochures_include_every_ordered_photo(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["logos"]["primaryAssetId"] = None
            gallery_ids = [f"gallery-{index}" for index in range(7)]
            assets = []
            for index, asset_id in enumerate([*gallery_ids, "document-photo"]):
                image = root / f"{asset_id}.png"
                Image.new("RGB", (640, 420), (30 + index * 20, 60, 180 - index * 10)).save(image)
                assets.append({"id": asset_id, "filename": image.name, "kind": "photo",
                               "contentType": "image/png", "path": str(image)})
            payload = {
                "brandSpec": configured,
                "brochurePhotoOrder": list(reversed(gallery_ids)),
                "agency": {"licenceNumber": "001234"},
                "property": confirmed_sale_property(),
            }
            copy = {
                "headline": "10 Test Street", "description": "Confirmed description.",
                "features": ["Confirmed feature"], "socialCaptions": ["Caption"], "approvalEmail": "Review",
            }
            manifest = {"assets": assets}
            warnings = []
            fonts = render.Fonts(configured, manifest, warnings)
            expected = [*reversed(gallery_ids), "document-photo"]
            pdf = root / "brochure.pdf"
            with patch.object(render, "draw_pdf_photo", wraps=render.draw_pdf_photo) as draw_photo:
                render.campaign_brochure(pdf, payload, manifest, copy, fonts, warnings)
            rendered = [call.args[1]["id"] for call in draw_photo.call_args_list if call.args[1]]
            self.assertEqual(rendered, expected)
            self.assertGreaterEqual(len(PdfReader(pdf).pages), 3)

            docx = root / "brochure.docx"
            render.campaign_docx(docx, payload, manifest, copy, fonts, warnings)
            self.assertEqual(len(Document(docx).inline_shapes), len(expected))

    def test_editorial_compacts_raster_assets_when_the_base_pack_exhausts_the_budget(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["layouts"]["sales"]["brochure"]["template"] = "editorial-a4"
            configured["logos"]["primaryAssetId"] = None
            plan = root / "floor-plan.jpg"
            Image.effect_noise((900, 1200), 70).convert("RGB").save(plan, quality=70)
            payload = {"brandSpec": configured, "property": confirmed_sale_property()}
            copy = {"headline": "Test property", "description": "Full narrative.",
                    "features": [], "socialCaptions": ["Caption"], "approvalEmail": "Review"}
            manifest = {"assets": [{"id": "plan", "filename": plan.name, "kind": "floor_plan",
                                    "contentType": "image/jpeg", "path": str(plan)}]}
            for filename, content in (("payload", payload), ("manifest", manifest), ("copy", copy)):
                (root / f"{filename}.json").write_text(json.dumps(content), encoding="utf-8")
            args = (root / "payload.json", root / "manifest.json", root / "copy.json")
            normal = root / "normal"
            render.render_campaign(*args, normal)
            normal_files = render.load_json(normal / "output-manifest.json")["files"]
            budget = sum((normal / item["path"]).stat().st_size for item in normal_files
                         if not item["path"].startswith("brochure-preview")) - 4096
            compact = root / "compact"
            with patch.object(render, "EDITORIAL_OUTPUT_TARGET_BYTES", budget):
                render.render_campaign(*args, compact)
            worker.validate_outputs(compact)
            result = render.load_json(compact / "output-manifest.json")
            self.assertLessEqual(sum((compact / item["path"]).stat().st_size for item in result["files"]), budget)
            self.assertTrue(any("downsampled" in warning for warning in result["warnings"]))
            self.assertEqual(len(result["files"]), len(normal_files))
            pages = PdfReader(compact / "property-brochure.pdf").pages
            self.assertIn("Floor Plans", pages[1].extract_text())
            self.assertIn("Full narrative.", pages[2].extract_text())

    def test_editorial_cover_fits_excerpt_and_preserves_full_narrative(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["layouts"]["sales"]["brochure"]["template"] = "editorial-a4"
            configured["logos"]["primaryAssetId"] = None
            hero = root / "hero.png"
            Image.new("RGB", (800, 500), "red").save(hero)
            description = "\n".join(f"Confirmed {index:02d}." for index in range(1, 17)) + " COVER_TAIL_MARKER"
            payload = {
                "brandSpec": configured,
                "photoOrder": ["hero"],
                "property": {
                    "address": "10 Test Street", "marketingType": "sale", "category": "farm", "isAuction": True, "price": 475000,
                    "factsStatus": "confirmed", "facts": {"berExempt": True, "berExemptionReason": "Test"},
                },
            }
            copy = {
                "headline": "A confirmed property at 10 Test Street", "description": description,
                "features": ["Confirmed feature"], "socialCaptions": ["Caption"], "approvalEmail": "Review",
            }
            manifest = {"assets": [{"id": "hero", "filename": hero.name, "kind": "photo",
                                    "contentType": "image/png", "path": str(hero)}]}
            output = root / "out"
            for filename, content in (("payload", payload), ("manifest", manifest), ("copy", copy)):
                (root / f"{filename}.json").write_text(json.dumps(content), encoding="utf-8")
            render.render_campaign(root / "payload.json", root / "manifest.json", root / "copy.json", output)
            pages = PdfReader(output / "property-brochure.pdf").pages
            cover_text = pages[0].extract_text().lower()
            self.assertIn("farm", cover_text)
            self.assertIn("for auction", cover_text)
            self.assertNotIn("COVER_TAIL_MARKER", pages[0].extract_text())
            self.assertIn("…", pages[0].extract_text())
            self.assertIn("COVER_TAIL_MARKER", "\n".join(page.extract_text() for page in pages[1:]))

    def test_editorial_logo_honours_supported_size_and_horizontal_placement(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            logo = root / "logo.png"
            Image.new("RGB", (400, 100), "#00FF00").save(logo)
            manifest = {"assets": [{"id": "logo", "filename": logo.name, "kind": "logo",
                                    "contentType": "image/png", "path": str(logo)}]}
            copy = {"headline": "Test property", "description": "Confirmed description", "features": [],
                    "socialCaptions": ["Caption"], "approvalEmail": "Review"}
            centres = {}
            for placement in ("top-left", "top-right"):
                configured = spec()
                configured["layouts"]["sales"]["brochure"]["template"] = "editorial-a4"
                configured["logos"]["placement"] = placement
                configured["logos"]["minimumWidthPx"] = 220
                render.validate_spec(configured)
                payload = {"brandSpec": configured, "property": confirmed_sale_property()}
                warnings = []
                pdf = root / f"{placement}.pdf"
                preview = root / f"{placement}.png"
                render.campaign_brochure(pdf, payload, manifest, copy, render.Fonts(configured, manifest, warnings), warnings)
                render.first_page_preview(pdf, preview)
                with Image.open(preview) as image:
                    pixels = image.convert("RGB")
                    green = Image.new("1", pixels.size)
                    green.putdata([g > 220 and r < 40 and b < 40 for r, g, b in pixels.getdata()])
                    bounds = green.getbbox()
                    self.assertIsNotNone(bounds)
                    points_per_pixel = 595.276 / pixels.width
                    self.assertGreaterEqual((bounds[2] - bounds[0]) * points_per_pixel, 164)
                    self.assertGreaterEqual(bounds[1] * points_per_pixel - 11, 32)
                    centres[placement] = (bounds[0] + bounds[2]) / 2 / pixels.width
            self.assertLess(centres["top-left"], 0.4)
            self.assertGreater(centres["top-right"], 0.6)

    def test_editorial_brand_qualification_rejects_unsupported_logo_settings(self):
        configured = spec()
        configured["layouts"]["sales"]["brochure"]["template"] = "editorial-a4"
        configured["logos"]["placement"] = "bottom-left"
        with self.assertRaisesRegex(ValueError, "supports only top-left, top-centre or top-right"):
            render.validate_spec(configured)
        configured["logos"]["primaryAssetId"] = None
        render.validate_spec(configured)

    def test_editorial_brand_qualification_rejects_logo_below_minimum_after_contain(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["layouts"]["sales"]["brochure"]["template"] = "editorial-a4"
            logo = root / "tall-logo.png"
            Image.new("RGB", (50, 400), "#00FF00").save(logo)
            manifest = {"assets": [{"id": "logo", "filename": logo.name, "kind": "logo",
                                    "contentType": "image/png", "path": str(logo)}]}
            spec_path = root / "spec.json"
            manifest_path = root / "manifest.json"
            spec_path.write_text(json.dumps(configured), encoding="utf-8")
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "logo configuration does not fit.*aspect ratio, minimum width and clear space"):
                render.render_brand(spec_path, manifest_path, root / "out")

    def test_editorial_brochure_uses_approved_template_and_paginates_full_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["layouts"]["lettings"]["brochure"]["template"] = "editorial-a4"
            configured["logos"]["primaryAssetId"] = None
            configured["ber"]["placement"] = "sidebar"
            assets = []
            for name in ("blue", "red"):
                image = root / f"{name}.png"
                Image.new("RGB", (620, 370), name).save(image)
                assets.append({"id": name, "kind": "photo", "contentType": "image/png", "path": str(image)})
            plan = root / "floor-plan.pdf"
            plan_pdf = pdf_canvas.Canvas(str(plan))
            plan_pdf.drawString(100, 500, "Ground floor")
            plan_pdf.save()
            assets.append({"id": "plan", "filename": plan.name, "kind": "floor_plan",
                           "contentType": "application/pdf", "path": str(plan)})
            payload = {
                "brandSpec": configured,
                "photoOrder": ["red", "blue"],
                "agency": {"licenceNumber": "001234"},
                "property": {
                    "address": "42 <Elm> Road", "marketingType": "letting", "price": 1900, "factsStatus": "confirmed",
                    "facts": {"rentPeriod": "month", "berRating": "B2", "berNumber": "123456789",
                              "berEpi": 105, "berIssueDate": "2025-01-01",
                              "accommodation.Entrance hall.dimensions": {
                                  "value": "3.36 m by 2.42 m", "status": "confirmed",
                              },
                              "accommodation.Entrance hall.description": {
                                  "value": "Tiled floor and coving", "status": "confirmed",
                              },
                              "accommodation.Utility room.description": "Sink and shelving",
                              "accommodation.Store room.dimensions": {
                                  "value": "Unconfirmed store room measurement", "status": "proposed",
                              }},
                },
            }
            copy = {
                "headline": "Four bedroom residence at 42 <Elm> Road",
                "description": ("A property description with confirmed information for prospective tenants. " * 80)[:5800]
                + "Final description marker.",
                "features": ["Confirmed feature"] * 15,
                "socialCaptions": ["Caption"],
                "approvalEmail": "Review",
            }
            output = root / "out"
            for filename, content in (("payload", payload), ("manifest", {"assets": assets}), ("copy", copy)):
                (root / f"{filename}.json").write_text(json.dumps(content), encoding="utf-8")
            render.render_campaign(root / "payload.json", root / "manifest.json", root / "copy.json", output)
            worker.validate_outputs(output)
            pages = PdfReader(output / "property-brochure.pdf").pages
            self.assertGreaterEqual(len(pages), 5)
            self.assertTrue(all(abs(float(page.mediabox.width) - 595.276) < .01 for page in pages))
            self.assertIn("Fourbedroomresidenceat42<Elm>Road", "".join(pages[0].extract_text().split()))
            self.assertRegex(pages[0].extract_text(), r"€1,900 per\s+month")
            self.assertIn("Floor Plans", pages[2].extract_text())
            self.assertTrue(all("Property details" in page.extract_text() for page in pages[3:]))
            all_text = "\n".join(page.extract_text() for page in pages)
            self.assertIn("Final description marker.", all_text)
            self.assertIn("Accommodation", all_text)
            self.assertRegex(all_text, r"Entrance hall\s*3\.36\s+m by 2\.42\s+m\s*Tiled floor and coving")
            self.assertRegex(all_text, r"Utility room\s*Sink and shelving")
            self.assertNotIn("Unconfirmed store room measurement", all_text)
            self.assertIn("BER number: 123456789", all_text)
            with Image.open(output / "brochure-preview-page-1.png") as cover:
                red, green, blue = cover.convert("RGB").getpixel((cover.width // 2, cover.height // 3))
                self.assertGreater(red, max(green, blue) + 100)

    def test_generated_output_validation_rejects_marker_only_pdf(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder)
            (output / "fake.pdf").write_bytes(b"%PDF-1.7\nnot a PDF object graph\n%%EOF\n")
            (output / "output-manifest.json").write_text(json.dumps({"files": [{
                "path": "fake.pdf", "filename": "fake.pdf", "kind": "brochure", "contentType": "application/pdf",
            }]}), encoding="utf-8")
            with self.assertRaises(PdfReadError):
                worker.validate_outputs(output)

    def test_social_layout_rejects_ber_and_logo_collisions(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            configured = spec()
            configured["logos"]["primaryAssetId"] = None
            configured["ber"]["placement"] = "footer"
            fonts = render.Fonts(configured, {"assets": []}, [])
            payload = {"brandSpec": configured, "property": {
                "address": "10 Test Street", "marketingType": "sale", "price": 475000,
                "priceQualifier": "Offers in excess of this fully confirmed guide price for the complete property and contents",
                "factsStatus": "confirmed",
                "facts": {"berRating": "A", "berNumber": "123456789", "berIssueDate": "2026-06-01", "berEpi": "45"},
            }}
            copy = {
                "headline": "Exceptional family residence with generous accommodation private garden bright interiors convenient access and beautifully presented rooms throughout",
                "description": "Description", "features": [], "socialCaptions": ["Caption"], "approvalEmail": "Review",
            }
            with self.assertRaisesRegex(ValueError, "BER panel overlaps"):
                render.social_image(root / "footer.png", payload, {"assets": []}, copy, fonts, "socialSquare", [])

            logo = root / "logo.png"
            Image.new("RGBA", (480, 160), "#17324D").save(logo)
            configured["ber"]["placement"] = "details"
            configured["logos"]["primaryAssetId"] = "logo"
            configured["logos"]["placement"] = "top-right"
            manifest = {"assets": [{"id": "logo", "kind": "logo", "contentType": "image/png", "path": str(logo)}]}
            fonts = render.Fonts(configured, manifest, [])
            copy["headline"] = "Short supported headline"
            with self.assertRaisesRegex(ValueError, "logo overlaps"):
                render.social_image(root / "logo-collision.png", payload, manifest, copy, fonts, "socialSquare", [])

    def test_backend_snapshot_renders_complete_letting_pack(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); out = root / "out"; out.mkdir()
            photo = root / "photo.jpg"; logo = root / "logo.png"
            image = Image.new("RGB", (1800, 1200), "#9EB7C9"); draw = ImageDraw.Draw(image); draw.rectangle((150, 160, 1650, 1050), fill="#F4F0E8"); image.save(photo, quality=90)
            Image.new("RGBA", (480, 160), "#17324D").save(logo)
            manifest = {"assets": [
                {"id": "photo", "filename": "front.jpg", "kind": "photo", "contentType": "image/jpeg", "path": str(photo)},
                {"id": "logo", "filename": "logo.png", "kind": "logo", "contentType": "image/png", "path": str(logo)},
            ]}
            payload = {
                "property": {"address": "10 Test Street Dublin", "marketingType": "letting", "price": 2400, "bedrooms": 2, "bathrooms": 1, "factsStatus": "confirmed", "facts": {
                    "berRating": {"value": "B2", "status": "confirmed"}, "berNumber": {"value": "123456789", "status": "confirmed"},
                    "berIssueDate": {"value": "2025-01-01", "status": "confirmed"}, "berEpi": {"value": "105", "status": "confirmed"},
                    "rentPeriod": {"value": "month", "status": "confirmed"},
                }},
                "brandSpec": spec(), "photoOrder": ["photo"], "crops": {"photo": {"x": 0.05, "y": 0.0, "width": 0.9, "height": 1.0}},
            }
            headline = "Spacious and beautifully presented two bedroom residence in a convenient Dublin setting with bright rooms and a private entrance"
            description = (("A carefully presented two bedroom home with confirmed accommodation and clear information for prospective tenants. " * 48) + "Final verified property detail.")[:5900]
            if not description.endswith("Final verified property detail."):
                description = description[:5850].rsplit(" ", 1)[0] + " Final verified property detail."
            copy = {"headline": headline, "description": description, "features": ["Two bedrooms", "One bathroom"], "socialCaptions": ["10 Test Street is available to let."], "approvalEmail": "Please review the campaign pack."}
            paths = {}
            for name, value in (("manifest", manifest), ("payload", payload), ("copy", copy)):
                paths[name] = root / f"{name}.json"; paths[name].write_text(json.dumps(value), encoding="utf-8")
            render.render_campaign(paths["payload"], paths["manifest"], paths["copy"], out)
            output = json.loads((out / "output-manifest.json").read_text())
            names = {item["filename"] for item in output["files"]}
            self.assertTrue({"property-brochure.pdf", "property-brochure.docx", "window-card.pdf", "social-square.png", "social-portrait.png", "brochure-preview-page-1.png", "brochure-preview-page-2.png", "window-card-preview.png"} <= names)
            text = "\n".join(page.extract_text() or "" for page in PdfReader(out / "property-brochure.pdf").pages)
            self.assertIn("BER: B2", text); self.assertIn("123456789", text); self.assertIn("105", text)
            self.assertIn("€2,400 per month", text)
            self.assertIn("Final verified property detail.", " ".join(text.split()))
            self.assertIn("Spacious and beautifully presented", text)
            document_text = "\n".join(paragraph.text for paragraph in Document(out / "property-brochure.docx").paragraphs)
            self.assertIn("Building Energy Rating", document_text); self.assertIn("BER: B2", document_text)
            self.assertIn("€2,400 per month", document_text)
            self.assertEqual(render.display_price(render.property_facts(payload)), "€2,400 per month")
            with Image.open(out / "social-square.png") as social: self.assertEqual((1000, 1000), social.size)
            self.assertEqual(render.ber_artwork({"rating": "B2", "issueDate": "2025-01-01"}).name, "old-b2.png")
            self.assertEqual(render.ber_artwork({"rating": "B", "issueDate": "2026-05-24"}).name, "new-b.png")
            if destination := os.environ.get("ESTATE_QA_OUTPUT"):
                target = Path(destination)
                if target.exists(): shutil.rmtree(target)
                shutil.copytree(out, target)

    def test_svg_rejects_external_references(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "unsafe.svg"
            path.write_text('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/a.png"/></svg>', encoding="utf-8")
            with self.assertRaises(ValueError): worker.inspect_svg(path)

    def test_svg_accepts_comments_and_rejects_external_embedded_styles(self):
        with tempfile.TemporaryDirectory() as folder:
            comment_path = Path(folder) / "commented.svg"
            comment_path.write_text(
                '<!-- Exported logo --><svg xmlns="http://www.w3.org/2000/svg"><style>.logo { fill: #112233; }</style><rect width="10" height="10"/></svg>',
                encoding="utf-8",
            )
            result = worker.inspect_svg(comment_path)
            self.assertEqual(result["colours"], ["#112233"])

            external_style = Path(folder) / "external-style.svg"
            external_style.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://example.com/logo.css");</style></svg>',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "external resources"):
                worker.inspect_svg(external_style)

    def test_pdf_bounds_page_geometry_and_scales_slender_previews(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);previews=root/"previews";previews.mkdir()
            slender=root/"slender.pdf";writer=PdfWriter();writer.add_blank_page(width=100,height=10000)
            with slender.open("wb") as stream:writer.write(stream)
            result=worker.inspect_pdf(slender,previews)
            with Image.open(previews/result["previews"][0]) as preview:
                self.assertLessEqual(max(preview.size),1400)
                self.assertLessEqual(preview.width*preview.height,worker.MAX_PDF_PREVIEW_PIXELS)
            oversized=root/"oversized.pdf";writer=PdfWriter();writer.add_blank_page(width=100,height=15000)
            with oversized.open("wb") as stream:writer.write(stream)
            with self.assertRaisesRegex(ValueError,"PDF page dimensions exceed the processing limit"):
                worker.inspect_pdf(oversized,previews)

    def test_pdf_preserves_page_text_and_discloses_scanned_pages(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);previews=root/"previews";previews.mkdir();path=root/"particulars.pdf"
            document=pdf_canvas.Canvas(str(path),pagesize=(400,300))
            document.drawString(40,250,"Ground floor reception room");document.showPage()
            document.drawString(40,250,"Three bedrooms on the first floor");document.showPage()
            document.showPage();document.save()
            result=worker.inspect_pdf(path,previews)
            self.assertEqual([item["page"] for item in result["pageTexts"]],[1,2,3])
            self.assertIn("Ground floor",result["pageTexts"][0]["text"])
            self.assertIn("Three bedrooms",result["pageTexts"][1]["text"])
            self.assertEqual(result["unavailableTextPages"],[3])
            self.assertTrue(result["textEvidenceAvailable"])

    def test_docx_extracts_table_text_and_discloses_empty_images(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);previews=root/"previews";previews.mkdir();path=root/"particulars.docx"
            document=Document();table=document.add_table(rows=1,cols=2);table.cell(0,0).text="Bedrooms";table.cell(0,1).text="3";document.save(path)
            result=worker.inspect_docx(path,previews)
            self.assertIn("Bedrooms | 3",result["text"])
            self.assertTrue(result["textEvidenceAvailable"])
            image=root/"scan.png";Image.new("RGB",(200,100),"white").save(image)
            scanned=worker.inspect_image(image,previews)
            self.assertFalse(scanned["textEvidenceAvailable"])
            self.assertIn("OCR is not available",scanned["evidenceLimitation"])

    def test_woff_and_woff2_names_are_read(self):
        candidates = [Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"), Path("/System/Library/Fonts/Supplemental/Arial.ttf")]
        source = next((item for item in candidates if item.exists()), None)
        if source is None: self.skipTest("No test font installed")
        with tempfile.TemporaryDirectory() as folder:
            for flavour in ("woff", "woff2"):
                output = Path(folder) / f"font.{flavour}"; font = TTFont(source); font.flavor = flavour; font.save(output); font.close()
                self.assertTrue(worker.inspect_font(output)["family"])
                configured = spec()
                configured["typography"]["heading"]["family"] = "DejaVu Sans" if "DejaVu" in worker.inspect_font(output)["family"] else "Arial"
                configured["typography"]["body"]["family"] = configured["typography"]["heading"]["family"]
                warnings = []
                fonts = render.Fonts(configured, {"assets": [{"id": flavour, "kind": "font", "contentType": f"font/{flavour}", "path": str(output)}]}, warnings)
                self.assertEqual(fonts.paths["heading"].suffix, ".ttf")
                self.assertTrue(any("does not provide weight 700" in warning for warning in warnings))

    def test_print_brand_previews_preserve_approved_aspect_ratios(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); out = root / "out"
            configured = spec()
            configured["logos"]["primaryAssetId"] = None
            configured["layouts"]["sales"]["windowCard"] = {"width": 360, "height": 240, "unit": "mm", "orientation": "landscape", "heroRatio": 0.6}
            spec_path = root / "spec.json"; manifest_path = root / "manifest.json"
            spec_path.write_text(json.dumps(configured), encoding="utf-8"); manifest_path.write_text('{"assets":[]}', encoding="utf-8")
            with patch.object(render,"social_image",wraps=render.social_image) as social_renderer,patch.object(render,"campaign_brochure",wraps=render.campaign_brochure) as brochure_renderer,patch.object(render,"window_card",wraps=render.window_card) as window_renderer:
                render.render_brand(spec_path, manifest_path, out)
            self.assertEqual(social_renderer.call_count,2)
            self.assertEqual([call.args[1]["property"]["marketingType"] for call in brochure_renderer.call_args_list],["sale","letting"])
            self.assertEqual([call.args[1]["property"]["marketingType"] for call in window_renderer.call_args_list],["sale","letting"])
            square_call,portrait_call=social_renderer.call_args_list
            self.assertEqual(square_call.args[5],"socialSquare")
            self.assertEqual(square_call.args[1]["property"]["marketingType"],"sale")
            self.assertEqual(square_call.args[1]["property"]["price"],475000)
            self.assertEqual(square_call.args[3]["headline"],"Sample property address")
            self.assertEqual(portrait_call.args[5],"socialPortrait")
            portrait_property=portrait_call.args[1]["property"]
            self.assertEqual(portrait_property["marketingType"],"letting")
            self.assertNotIn("rent",portrait_property)
            self.assertEqual(portrait_property["facts"]["rentPeriod"],"month")
            self.assertEqual(portrait_call.args[3]["headline"],"Sample property address")
            self.assertEqual(render.display_price(render.property_facts(portrait_call.args[1])),"€2,450 per month")
            with Image.open(out / "brand-window-preview.png") as preview:
                self.assertGreater(preview.width, preview.height)
                self.assertAlmostEqual(preview.width / preview.height, 360 / 240, places=2)
                self.assertLessEqual(max(preview.size), 1700)
            with Image.open(out / "brand-brochure-preview.png") as brochure:
                self.assertLess(brochure.width, brochure.height)
            with Image.open(out / "brand-social-square.png") as social:
                self.assertEqual(social.size, (1080, 1080))
                green_pixels=sum(1 for red,green,blue in social.convert("RGB").getdata() if green>110 and green>red*1.4 and green>blue*1.2)
                self.assertGreater(green_pixels, 500)  # Official BER motif is rendered by the real social component.
                top=ImageStat.Stat(social.crop((0,0,social.width,social.height//3))).mean
                bottom=ImageStat.Stat(social.crop((0,social.height*2//3,social.width,social.height))).mean
                self.assertNotEqual(tuple(round(value) for value in top),tuple(round(value) for value in bottom))
            with Image.open(out / "brand-social-portrait.png") as portrait:
                self.assertEqual(portrait.size, (1080, 1350))
            for name in ("brand-lettings-brochure-preview.png","brand-lettings-window-preview.png"):
                self.assertTrue((out/name).is_file(),name)
            self.assertFalse((out / ".brand-synthetic-property.png").exists())
            self.assertFalse(any(out.glob(".brand-*.pdf")))

    def test_brand_qualification_rejects_incompatible_lettings_print_layout(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);configured=spec();configured["logos"]["primaryAssetId"]=None
            configured["layouts"]["lettings"]["brochure"]={"width":148,"height":210,"unit":"mm","orientation":"portrait","heroRatio":0.48}
            configured["spacing"]["pageMarginsMm"]=[15,50,16,50]
            spec_path=root/"spec.json";manifest_path=root/"manifest.json"
            spec_path.write_text(json.dumps(configured),encoding="utf-8");manifest_path.write_text('{"assets":[]}',encoding="utf-8")
            with self.assertRaisesRegex(ValueError,"Brochure margins leave insufficient content width"):
                render.render_brand(spec_path,manifest_path,root/"out")

    def test_social_overlay_is_safe_across_light_dark_and_varied_photos(self):
        configured = spec()
        self.assertEqual(render.validate_social_overlay(configured), "white")
        primary = tuple(int(configured["colours"]["primary"][index:index+2], 16) for index in (1, 3, 5))
        alpha = round(configured["imagery"]["overlayOpacity"] * 255)
        for name, photo in (
            ("light", Image.new("RGB", (400, 200), "white")),
            ("dark", Image.new("RGB", (400, 200), "black")),
            ("varied", Image.new("RGB", (400, 200), "white")),
        ):
            if name == "varied": ImageDraw.Draw(photo).rectangle((0, 0, 199, 199), fill="black")
            overlay = Image.new("RGBA", photo.size, (*primary, alpha))
            composite = Image.alpha_composite(photo.convert("RGBA"), overlay).convert("RGB")
            self.assertEqual(render.social_text_colour(composite, (0, 0, *photo.size)), "white", name)
        configured["imagery"]["overlayOpacity"] = 0.3
        message = "Social overlay contrast is unsafe across light and dark property photos; increase imagery.overlayOpacity or choose a darker or lighter primary colour"
        with self.assertRaises(ValueError) as raised: render.validate_spec(configured)
        self.assertEqual(str(raised.exception), message)

    def test_docx_uses_selected_font_family_and_weight(self):
        serif=[Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"),Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf")]
        sans=[Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),Path("/System/Library/Fonts/Supplemental/Arial.ttf")]
        if not all(path.exists() for path in serif):serif=[Path("/System/Library/Fonts/Supplemental/Georgia.ttf"),Path("/System/Library/Fonts/Supplemental/Georgia Bold.ttf")]
        sans_regular=next((path for path in sans if path.exists()),None)
        if not all(path.exists() for path in serif) or sans_regular is None:self.skipTest("Required serif/sans test fonts are unavailable")
        configured=spec();configured["logos"]["primaryAssetId"]=None;configured["typography"]["heading"]={"family":"Georgia","fallbacks":["Times New Roman","serif"],"weight":700};configured["typography"]["body"]={"family":"Arial","fallbacks":["DejaVu Sans","sans-serif"],"weight":400}
        with tempfile.TemporaryDirectory() as folder,patch.dict(render.SYSTEM_FONTS,{"serif":serif,"arial":[sans_regular]},clear=False):
            warnings=[];fonts=render.Fonts(configured,{"assets":[]},warnings)
            self.assertEqual(render.font_weight(fonts.paths["heading"]),700);self.assertEqual(fonts.word("heading"),render.font_family_name(fonts.paths["heading"]));self.assertEqual(fonts.word("body"),render.font_family_name(fonts.paths["body"]))
            payload={"brandSpec":configured,"property":{"address":"10 Test Street","marketingType":"sale","price":475000,"factsStatus":"confirmed","facts":{"berRating":"A","berNumber":"123456789","berIssueDate":"2026-06-01","berEpi":"45"}}};copy={"headline":"Serif heading verification","description":"Body font verification.","features":[],"socialCaptions":["Preview"],"approvalEmail":"Review"}
            output=Path(folder)/"font-verification.docx";render.campaign_docx(output,payload,{"assets":[]},copy,fonts,warnings);document=Document(output);title=document.styles["Title"];normal=document.styles["Normal"]
            self.assertEqual(title.element.rPr.rFonts.get(qn("w:ascii")),fonts.word("heading"));self.assertEqual(title.element.rPr.rFonts.get(qn("w:hAnsi")),fonts.word("heading"));self.assertTrue(title.font.bold)
            self.assertEqual(normal.element.rPr.rFonts.get(qn("w:ascii")),fonts.word("body"));self.assertEqual(normal.element.rPr.rFonts.get(qn("w:hAnsi")),fonts.word("body"));self.assertFalse(normal.font.bold)
            if destination:=os.environ.get("ESTATE_FONT_QA_OUTPUT"):
                target=Path(destination);target.mkdir(parents=True,exist_ok=True);shutil.copy2(output,target/"property-brochure.docx")


if __name__ == "__main__": unittest.main()

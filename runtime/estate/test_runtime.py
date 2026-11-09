import json
import os
import shutil
import tempfile
import unittest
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


class EstateRuntimeTest(unittest.TestCase):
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

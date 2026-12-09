"""Synthetic container qualification; never uses customer files or provider APIs."""
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from docx import Document
from docx.enum.section import WD_ORIENT
from docx.opc.constants import RELATIONSHIP_TYPE
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches
from openpyxl import Workbook, load_workbook
from PIL import Image
from pptx import Presentation
from pypdf import PdfReader, PdfWriter

with tempfile.TemporaryDirectory(prefix="office-qualification-") as _root_name:
    root = Path(_root_name)
    doc = Document()
    doc.add_heading("Office qualification", 0)
    doc.add_paragraph("A synthetic document used to verify the hosted runtime.")
    doc.add_table(rows=2, cols=2).cell(0, 0).text = "Table content"
    Image.new("RGB", (240, 100), "#214966").save(root / "image.png")
    doc.add_picture(str(root / "image.png"), width=Inches(2))
    hyperlink_paragraph = doc.add_paragraph("A normal external hyperlink: ")
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), doc.part.relate_to("https://example.com", RELATIONSHIP_TYPE.HYPERLINK, is_external=True))
    hyperlink.append(OxmlElement("w:r"))
    hyperlink_paragraph._p.append(hyperlink)
    section = doc.sections[0]
    section.orientation = WD_ORIENT.LANDSCAPE
    section.page_width, section.page_height = section.page_height, section.page_width
    doc.save(root / "document.docx")
    assert "synthetic" in Document(root / "document.docx").paragraphs[1].text
    book = Workbook()
    book.active.append(["Amount", "Double"])
    book.active.append([21, "=A2*2"])
    book.active.print_area = "A1:B2"
    book.active.page_setup.orientation = "landscape"
    book.save(root / "workbook.xlsx")
    assert load_workbook(root / "workbook.xlsx").active["B2"].value == "=A2*2"
    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[0])
    slide.shapes.title.text = "Office qualification"
    slide.placeholders[1].text = "Synthetic presentation"
    deck.save(root / "presentation.pptx")
    assert len(Presentation(root / "presentation.pptx").slides) == 1
    pdf_writer = PdfWriter()
    pdf_writer.add_blank_page(width=11 * 72, height=8.5 * 72)
    with (root / "source.pdf").open("wb") as stream:
        pdf_writer.write(stream)
    cli = "/opt/office/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js"
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("Node.js is required for office qualification")
    receipts = []
    pdfs = [root / "source.pdf"]
    for name in ["document.docx", "workbook.xlsx", "presentation.pptx"]:
        pdf = root / (name + ".pdf")
        subprocess.run([node, cli, "convert", "--input", str(root/name), "--output", str(pdf)], check=True, capture_output=True, text=True, timeout=120)
        reader = PdfReader(pdf)
        assert len(reader.pages) >= 1
        assert any((p.extract_text() or "").strip() for p in reader.pages)
        receipts.append({"input": name, "pdfPages": len(reader.pages), "pdfBytes": pdf.stat().st_size})
        pdfs.append(pdf)
    recalculated = root / "calculated.xlsx"
    subprocess.run([node, cli, "recalculate", "--input", str(root/"workbook.xlsx"), "--output", str(recalculated)], check=True, capture_output=True, text=True, timeout=120)
    assert load_workbook(recalculated, data_only=True).active["B2"].value == 42
    rendered = []
    for index, pdf in enumerate(pdfs):
        pages = root / f"pages-{index}"
        result = subprocess.run(
            [node, cli, "render", "--input", str(pdf), "--output-dir", str(pages), "--pages", "all",
             "--dpi", "120", "--max-pages", "100", "--max-pixels", "10000000", "--max-dimension", "1600"],
            check=True, capture_output=True, text=True, timeout=120,
        )
        manifest = json.loads(result.stdout)
        images = manifest["images"]
        assert images and len(images) <= 100
        assert all(image["width"] <= 1600 and image["height"] <= 1600 for image in images)
        assert sum(image["byteLength"] for image in images) <= 100 * 1024 * 1024
        for image in images:
            output = Path(image["path"])
            assert output.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
        rendered.append({"input": pdf.name, "pages": len(images), "bytes": sum(image["byteLength"] for image in images)})

    # Exercise the production preview cache and its DOCX/XLSX/PPTX-to-PDF path,
    # rather than qualifying only the lower-level converter CLI.
    preview_sources = [
        {"path": str(root / "document.docx"), "filename": "document.docx", "contentType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
        {"path": str(root / "workbook.xlsx"), "filename": "workbook.xlsx", "contentType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
        {"path": str(root / "presentation.pptx"), "filename": "presentation.pptx", "contentType": "application/vnd.openxmlformats-officedocument.presentationml.presentation"},
        {"path": str(root / "source.pdf"), "filename": "source.pdf", "contentType": "application/pdf"},
    ]
    preview_script = r"""
    import { createHash } from 'node:crypto';
    import { readFile } from 'node:fs/promises';
    import { DocumentPreviewRuntime } from '/opt/office/packages/hosted-office/dist/document-preview-runtime.js';
    const sources = JSON.parse(process.argv[1]);
    const runtime = new DocumentPreviewRuntime();
    const receipts = [];
    console.info = () => {};
    try {
      for (const [index, source] of sources.entries()) {
        const bytes = await readFile(source.path);
        const digest = createHash('sha256').update(bytes).digest('hex');
        const previewId = `qualification-${String(index).padStart(4, '0')}`;
        await runtime.submit({ previewId, filename: source.filename, contentType: source.contentType, digest, bytesBase64: bytes.toString('base64') });
        let status;
        for (let attempt = 0; attempt < 500; attempt++) {
          status = runtime.status(previewId);
          if (status.status !== 'preparing') break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (status?.status !== 'ready' || !status.pageCount || status.pageCount > 100) throw new Error(`Preview qualification failed: ${status?.error ?? status?.status}`);
        const page = await runtime.page(previewId, 1);
        if (!Buffer.from(page).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('Preview page is not PNG');
        receipts.push({ input: source.filename, pages: status.pageCount, firstPageBytes: page.byteLength });
      }
    } finally { await runtime.dispose(); }
    process.stdout.write(`${JSON.stringify(receipts)}\n`);
    """
    preview_result = subprocess.run(
        [node, "--input-type=module", "--eval", preview_script, json.dumps(preview_sources)],
        check=True, capture_output=True, text=True, timeout=600,
    )
    preview_receipts = json.loads(preview_result.stdout.strip().splitlines()[-1])
    assert len(preview_receipts) == 4
    print(json.dumps({"passed": True, "files": receipts, "formulaResult": 42, "rendered": rendered, "previewRuntime": preview_receipts}))

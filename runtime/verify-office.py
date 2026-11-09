"""Synthetic container qualification; never uses customer files or provider APIs."""
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from docx import Document
from openpyxl import Workbook, load_workbook
from pptx import Presentation
from pypdf import PdfReader

root = Path(tempfile.mkdtemp(prefix="office-qualification-"))
doc = Document()
doc.add_heading("Office qualification", 0)
doc.add_paragraph("A synthetic document used to verify the hosted runtime.")
doc.save(root / "document.docx")
assert "synthetic" in Document(root / "document.docx").paragraphs[1].text
book = Workbook()
book.active.append(["Amount", "Double"])
book.active.append([21, "=A2*2"])
book.save(root / "workbook.xlsx")
assert load_workbook(root / "workbook.xlsx").active["B2"].value == "=A2*2"
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = "Office qualification"
slide.placeholders[1].text = "Synthetic presentation"
deck.save(root / "presentation.pptx")
assert len(Presentation(root / "presentation.pptx").slides) == 1
cli = "/opt/office/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js"
node = shutil.which("node")
if node is None:
    raise RuntimeError("Node.js is required for office qualification")
receipts = []
for name in ["document.docx", "workbook.xlsx", "presentation.pptx"]:
    pdf = root / (name + ".pdf")
    subprocess.run([node, cli, "convert", "--input", str(root/name), "--output", str(pdf)], check=True, capture_output=True, text=True, timeout=120)
    reader = PdfReader(pdf)
    assert len(reader.pages) >= 1
    assert any((p.extract_text() or "").strip() for p in reader.pages)
    receipts.append({"input": name, "pdfPages": len(reader.pages), "pdfBytes": pdf.stat().st_size})
recalculated = root / "calculated.xlsx"
subprocess.run([node, cli, "recalculate", "--input", str(root/"workbook.xlsx"), "--output", str(recalculated)], check=True, capture_output=True, text=True, timeout=120)
assert load_workbook(recalculated, data_only=True).active["B2"].value == 42
subprocess.run([node, cli, "render", "--input", str(root/"document.docx.pdf"), "--output-dir", str(root/"pages"), "--pages", "1"], check=True, capture_output=True, text=True, timeout=120)
assert list((root/"pages").glob("*.png"))
print(json.dumps({"passed": True, "files": receipts, "formulaResult": 42, "renderedPage": True}))

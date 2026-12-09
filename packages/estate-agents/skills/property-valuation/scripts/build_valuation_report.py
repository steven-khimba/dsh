#!/usr/bin/env python3
"""Build a source-aware Irish property valuation report as a Word document.

The JSON contract intentionally separates facts, evidence, calculations,
assumptions and the valuer-confirmed conclusion. Missing confirmation produces a
clearly labelled draft rather than a signed or final-looking report.
"""

from __future__ import annotations

import argparse
import io
import json
import re
import sys
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, DecimalException, InvalidOperation
from pathlib import Path
from typing import Any

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Inches, Pt, RGBColor
from PIL import Image as PILImage
from PIL import ImageOps
from valuation_calculations import CalculationError, calculate

MAX_INPUT_BYTES = 5 * 1024 * 1024
MAX_PHOTO_BYTES = 20 * 1024 * 1024
EVIDENCE_STATUSES = {"supplied", "observed", "assumption", "calculated"}
TRANSACTION_STATUSES = {"completed_sale", "asking_price", "agreed_sale", "letting", "asking_rent", "not_applicable"}
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class ReportError(ValueError):
    pass


def validate_xml_text(value: Any, label: str = "input") -> None:
    """Reject JSON strings that Word's XML format cannot represent."""
    if isinstance(value, str):
        for character in value:
            codepoint = ord(character)
            if codepoint in {0x09, 0x0A, 0x0D} or 0x20 <= codepoint <= 0xD7FF \
                    or 0xE000 <= codepoint <= 0xFFFD or 0x10000 <= codepoint <= 0x10FFFF:
                continue
            raise ReportError(f"{label} contains a character that cannot be written to Word")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            validate_xml_text(item, f"{label}[{index}]")
    elif isinstance(value, dict):
        for key, item in value.items():
            validate_xml_text(item, f"{label}.{key}")


def text(value: Any, label: str, *, required: bool = False, maximum: int = 4_000) -> str:
    if value is None:
        if required:
            raise ReportError(f"{label} is required")
        return ""
    if not isinstance(value, str):
        raise ReportError(f"{label} must be text")
    clean = value.strip()
    if required and not clean:
        raise ReportError(f"{label} is required")
    if len(clean) > maximum:
        raise ReportError(f"{label} is too long")
    return clean


def object_value(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ReportError(f"{label} must be an object")
    return value


def list_value(value: Any, label: str, *, maximum: int = 100) -> list[Any]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > maximum:
        raise ReportError(f"{label} must be an array with at most {maximum} items")
    return value


def strict_date(result: str, label: str) -> str:
    if not DATE_RE.fullmatch(result):
        raise ReportError(f"{label} must use YYYY-MM-DD")
    try:
        date.fromisoformat(result)
    except ValueError as error:
        raise ReportError(f"{label} must be a valid calendar date") from error
    return result


def date_value(value: Any, label: str, issues: list[str], *, required: bool = True) -> str:
    result = text(value, label)
    if not result:
        if required:
            issues.append(f"Confirm {label.replace('_', ' ')}.")
    else:
        strict_date(result, label)
    return result


def decimal_value(value: Any, label: str) -> Decimal | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise ReportError(f"{label} must be a number")
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError) as error:
        raise ReportError(f"{label} must be a number") from error
    if not result.is_finite() or result < 0:
        raise ReportError(f"{label} must be a finite, non-negative number")
    return result


ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
        "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]


def integer_words(value: int) -> str:
    if value < 20:
        return ONES[value]
    if value < 100:
        return TENS[value // 10] + (f"-{ONES[value % 10]}" if value % 10 else "")
    if value < 1_000:
        remainder = value % 100
        return f"{ONES[value // 100]} hundred" + (f" and {integer_words(remainder)}" if remainder else "")
    for scale, name in ((1_000_000_000, "billion"), (1_000_000, "million"), (1_000, "thousand")):
        if value >= scale:
            remainder = value % scale
            joiner = " and " if remainder and remainder < 100 else " "
            return f"{integer_words(value // scale)} {name}" + (f"{joiner}{integer_words(remainder)}" if remainder else "")
    raise ReportError("valuation amount exceeds the supported words range")


def amount_words(amount: Decimal, currency: str) -> str:
    try:
        rounded = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        units = int(rounded)
        cents = int((rounded - units) * 100)
    except (DecimalException, OverflowError, ValueError) as error:
        raise ReportError("valuation amount exceeds the supported words range") from error
    unit_name = "euro" if currency == "EUR" else currency
    result = f"{integer_words(units)} {unit_name}"
    if cents:
        result += f" and {integer_words(cents)} cents"
    return result


MONEY_FIELDS = {
    "amount", "adjusted_rate", "base_rate", "cost_rate", "developer_profit", "depreciation",
    "gross_development_value", "indicated_residual_value", "indicated_value", "mean_rate",
    "median_rate", "net_annual_rent", "other_costs", "present_value", "price", "replacement_cost",
    "selected_rate", "terminal_present_value", "terminal_value", "total_costs",
}


def calculation_value(label: str, value: Any, currency: str, area_unit: str = "") -> str:
    if value is None:
        return "Not applicable"
    key = label.lower()
    if key in MONEY_FIELDS:
        try:
            amount = Decimal(str(value))
        except (InvalidOperation, ValueError):
            return str(value)
        prefix = "€" if currency == "EUR" else f"{currency} "
        suffix = f" per {area_unit}" if key.endswith("rate") and area_unit else ""
        return f"{prefix}{amount:,.2f}{suffix}"
    if key == "evidence_status":
        return str(value).replace("_", " ").capitalize()
    if key.endswith("_percent"):
        if isinstance(value, list):
            return ", ".join(f"{item}%" for item in value)
        return f"{value}%"
    return str(value)


def add_calculation_data(document: Document, heading: str, data: dict[str, Any], currency: str) -> None:
    area_unit = str(data.get("area_unit", ""))
    scalar_rows = []
    nested: list[tuple[str, list[Any]]] = []
    for key, value in data.items():
        if isinstance(value, list):
            nested.append((key, value))
        elif not isinstance(value, dict):
            scalar_rows.append([key.replace("_", " ").title(), calculation_value(key, value, currency, area_unit)])
    if scalar_rows:
        add_table(document, ["Measure", heading], scalar_rows, widths=[2.5, 4.1])
    for key, values in nested:
        if not values:
            continue
        nested_heading = document.add_paragraph(key.replace("_", " ").title())
        nested_heading.paragraph_format.keep_with_next = True
        nested_heading.runs[0].bold = True
        if all(isinstance(item, dict) for item in values):
            headers = list(dict.fromkeys(field for item in values for field in item))[:8]
            rows = [[calculation_value(field, item.get(field), currency, area_unit) for field in headers] for item in values]
            add_table(document, [field.replace("_", " ").title() for field in headers], rows)
        else:
            rows = [[str(index), calculation_value("amount" if key == "costs" else key, value, currency, area_unit)]
                    for index, value in enumerate(values, 1)]
            add_table(document, ["Item", "Value"], rows, widths=[2.5, 4.1])


def add_covering_letter(document: Document, value: Any) -> None:
    if value is None:
        return
    add_heading(document, "Covering Letter")
    if isinstance(value, str):
        body = text(value, "covering_letter", required=True, maximum=20_000)
        for paragraph in re.split(r"\n\s*\n", body):
            document.add_paragraph(paragraph.strip())
    elif isinstance(value, dict):
        for key, label in (("addressee", "Addressee"), ("date", "Date"), ("subject", "Subject")):
            content = text(value.get(key), f"covering_letter.{key}", maximum=2_000)
            if content:
                add_labelled(document, label, content)
        body = text(value.get("body"), "covering_letter.body", required=True, maximum=20_000)
        for paragraph in re.split(r"\n\s*\n", body):
            document.add_paragraph(paragraph.strip())
        closing = text(value.get("closing"), "covering_letter.closing", maximum=500)
        signatory = text(value.get("signatory"), "covering_letter.signatory", maximum=500)
        signatory_title = text(value.get("signatory_title"), "covering_letter.signatory_title", maximum=500)
        for content in (closing, signatory, signatory_title):
            if content:
                document.add_paragraph(content)
    else:
        raise ReportError("covering_letter must be text or an object")


def set_cell_shading(cell: Any, colour: str) -> None:
    properties = cell._tc.get_or_add_tcPr()
    shading = properties.find(qn("w:shd")) or OxmlElement("w:shd")
    shading.set(qn("w:fill"), colour)
    if shading.getparent() is None:
        properties.append(shading)


def set_cell_margins(cell: Any, value: int = 110) -> None:
    properties = cell._tc.get_or_add_tcPr()
    margins = properties.first_child_found_in("w:tcMar")
    if margins is None:
        margins = OxmlElement("w:tcMar")
        properties.append(margins)
    for edge in ("top", "start", "bottom", "end"):
        item = margins.find(qn(f"w:{edge}")) or OxmlElement(f"w:{edge}")
        item.set(qn("w:w"), str(value))
        item.set(qn("w:type"), "dxa")
        if item.getparent() is None:
            margins.append(item)


def set_table_borders(table: Any) -> None:
    properties = table._tbl.tblPr
    borders = properties.first_child_found_in("w:tblBorders")
    if borders is None:
        borders = OxmlElement("w:tblBorders")
        properties.append(borders)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        item = borders.find(qn(f"w:{edge}")) or OxmlElement(f"w:{edge}")
        item.set(qn("w:val"), "single")
        item.set(qn("w:sz"), "4")
        item.set(qn("w:color"), "D9D9D9")
        if item.getparent() is None:
            borders.append(item)


def add_table(document: Document, headers: list[str], rows: list[list[str]], widths: list[float] | None = None) -> Any:
    table = document.add_table(rows=1, cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    table.rows[0]._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
    if widths:
        for index, width in enumerate(widths):
            table.columns[index].width = Inches(width)
    for index, header in enumerate(headers):
        cell = table.rows[0].cells[index]
        cell.text = header
        set_cell_shading(cell, "E1E1E1")
        for run in cell.paragraphs[0].runs:
            run.bold = True
            run.font.color.rgb = RGBColor(0, 0, 0)
        if widths:
            cell.width = Inches(widths[index])
    for row_index, values in enumerate(rows):
        cells = table.add_row().cells
        cells[0]._tc.getparent().get_or_add_trPr().append(OxmlElement("w:cantSplit"))
        for index, value in enumerate(values):
            cells[index].text = value
            cells[index].vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            if widths:
                cells[index].width = Inches(widths[index])
            set_cell_margins(cells[index])
            if row_index % 2:
                set_cell_shading(cells[index], "F5F5F5")
    for cell in table.rows[0].cells:
        set_cell_margins(cell)
    # Keep short calculation and context tables together. Long evidence tables
    # must remain splittable so the repeated header can carry across pages.
    if len(rows) <= 3 and all(len(value) <= 180 and "\n" not in value for row in rows for value in row):
        for row in table.rows[:-1]:
            for cell in row.cells:
                for paragraph in cell.paragraphs:
                    paragraph.paragraph_format.keep_with_next = True
    set_table_borders(table)
    document.add_paragraph().paragraph_format.space_after = Pt(2)
    return table


def configure_document(document: Document, is_final: bool, report_date: str) -> None:
    section = document.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(2.54)
    section.left_margin = section.right_margin = Cm(2.2)
    section.header_distance, section.footer_distance = Cm(1), Cm(1)
    styles = document.styles
    normal = styles["Normal"]
    normal.font.name, normal.font.size, normal.font.color.rgb = "Liberation Serif", Pt(10.5), RGBColor(32, 32, 32)
    normal.paragraph_format.space_after, normal.paragraph_format.line_spacing = Pt(7), 1.12
    title = styles["Title"]
    title.font.name, title.font.size, title.font.bold, title.font.color.rgb = "Liberation Serif", Pt(30), True, RGBColor(0, 0, 0)
    title.paragraph_format.space_after = Pt(16)
    inherited_style = title
    while inherited_style is not None:
        properties = inherited_style._element.get_or_add_pPr()
        border = properties.find(qn("w:pBdr"))
        if border is not None:
            properties.remove(border)
        inherited_style = inherited_style.base_style
    for name, size in (("Heading 1", 14), ("Heading 2", 12)):
        style = styles[name]
        style.font.name, style.font.size, style.font.bold, style.font.color.rgb = "Liberation Serif", Pt(size), True, RGBColor(0, 0, 0)
        style.paragraph_format.keep_with_next = True
        style.paragraph_format.space_before, style.paragraph_format.space_after = Pt(14), Pt(6)
    for name in ("Normal", "Title", "Heading 1", "Heading 2"):
        fonts = styles[name]._element.get_or_add_rPr().rFonts
        if fonts is not None:
            for attribute in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
                fonts.attrib.pop(qn(f"w:{attribute}"), None)
    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = footer.add_run(f"{'Final valuation report' if is_final else 'Draft valuation report'} | {report_date or 'Report date pending'}")
    run.font.size, run.font.color.rgb = Pt(8), RGBColor(90, 90, 90)
    document.core_properties.author = "DSH Property Valuation"
    document.core_properties.last_modified_by = "DSH Property Valuation"
    document.core_properties.title = "Property valuation report"
    document.core_properties.subject = "Property valuation"
    document.core_properties.keywords = ""
    document.core_properties.comments = ""


def add_heading(document: Document, label: str, level: int = 1) -> None:
    document.add_heading(label, level=level)


def add_labelled(document: Document, label: str, value: str) -> None:
    paragraph = document.add_paragraph()
    paragraph.add_run(f"{label}: ").bold = True
    paragraph.add_run(value or "Not confirmed")


def validate(payload: dict[str, Any]) -> tuple[dict[str, Any], list[str], bool]:
    validate_xml_text(payload)
    assignment = object_value(payload.get("assignment"), "assignment")
    property_data = object_value(payload.get("property"), "property")
    valuation = object_value(payload.get("valuation", {}), "valuation")
    inspection = object_value(payload.get("inspection", {}), "inspection")
    professional_review = object_value(payload.get("professional_review", {}), "professional_review")
    issues: list[str] = []
    dates = object_value(payload.get("dates", {}), "dates")
    inspection_type = text(inspection.get("type"), "inspection type")
    desktop = inspection_type == "desktop"
    inspection_date = date_value(dates.get("inspection"), "inspection_date", issues, required=not desktop)
    instruction_date = date_value(dates.get("instruction"), "instruction_date", issues, required=False)
    desktop_review_date = date_value(dates.get("desktop_review"), "desktop_review_date", issues, required=False)
    valuation_date = date_value(dates.get("valuation"), "valuation_date", issues)
    report_date = date_value(dates.get("report"), "report_date", issues)
    inspection_date_display = inspection_date or "Not confirmed"
    if desktop:
        inspection_date_display = "No inspection carried out"
        if inspection.get("physical_inspection") is True:
            issues.append("Resolve the contradiction between a desktop instruction and a physical inspection.")
            inspection_date_display = "Not confirmed"
        if inspection_date:
            issues.append("Leave the inspection date blank for a desktop instruction. Record the instruction or desktop review date separately.")
    property_count = assignment.get("property_count")
    if isinstance(property_count, bool) or not isinstance(property_count, int) or property_count < 1:
        raise ReportError("assignment.property_count must be a positive integer")
    assets = list_value(payload.get("properties"), "properties")
    if assets and len(assets) != property_count:
        issues.append("The stated property count does not match the supplied property records.")
    assignment_county = text(assignment.get("county"), "assignment.county")
    property_county = text(property_data.get("county"), "property.county", required=True)
    if not assignment_county:
        issues.append("Confirm assignment county.")
    if assignment_county and assignment_county.casefold() != property_county.casefold():
        issues.append("The assignment county and property county do not match.")
    letter_subject = text(assignment.get("letter_subject"), "assignment.letter_subject")
    if property_count == 1 and re.search(r"\b(units|properties|assets)\b", letter_subject, re.I):
        issues.append("The covering-letter subject appears plural for a single-property report.")
    amount = decimal_value(valuation.get("amount"), "valuation.amount")
    currency = text(valuation.get("currency"), "valuation.currency")
    if not currency:
        issues.append("Confirm valuation currency.")
    assumptions = list_value(payload.get("assumptions"), "assumptions", maximum=60)
    for index, item in enumerate(assumptions):
        if not isinstance(item, dict):
            raise ReportError(f"assumptions[{index}] must be an object")
        text(item.get("text"), f"assumptions[{index}].text", required=True)
        if item.get("confirmed") is not True:
            issues.append(f"Confirm assumption {index + 1} or remove it.")
    for name, value in (("client name", assignment.get("client_name")), ("addressee", assignment.get("addressee")),
                        ("purpose", assignment.get("purpose")), ("property address", property_data.get("address")),
                        ("interest valued", property_data.get("interest")), ("inspection type", inspection.get("type")),
                        ("basis of value", valuation.get("basis")), ("tax treatment", valuation.get("tax_treatment"))):
        if not text(value, name):
            issues.append(f"Confirm {name}.")
    if inspection_type not in {"physical", "desktop", "external"}:
        issues.append("Inspection type must be physical, desktop or external.")
    if valuation.get("methodology_confirmed") is not True:
        issues.append("The qualified valuer has not confirmed the valuation methodology.")
    if valuation.get("material_assumptions_confirmed") is not True:
        issues.append("The qualified valuer has not confirmed the material assumptions.")
    evidence = list_value(payload.get("evidence"), "evidence", maximum=100)
    if not evidence:
        issues.append("Record the evidence supporting the valuation conclusion.")
    evidence_ids: set[str] = set()
    evidence_rows: list[list[str]] = []
    for index, item in enumerate(evidence):
        field = f"evidence[{index}]"
        item = object_value(item, field)
        evidence_id = text(item.get("id"), f"{field}.id")
        if not evidence_id:
            issues.append(f"Record a stable identifier for evidence item {index + 1}.")
        elif evidence_id in evidence_ids:
            raise ReportError("evidence identifiers must be unique")
        else:
            evidence_ids.add(evidence_id)
        status = item.get("status")
        if not isinstance(status, str) or status not in EVIDENCE_STATUSES:
            raise ReportError(f"{field}.status must be supplied, observed, assumption or calculated")
        transaction_status = item.get("transaction_status", "not_applicable")
        if not isinstance(transaction_status, str) or transaction_status not in TRANSACTION_STATUSES:
            raise ReportError(f"{field}.transaction_status must be completed_sale, asking_price, agreed_sale, letting, asking_rent or not_applicable")
        source = object_value(item.get("source", {}), f"{field}.source")
        source_label = text(source.get("title"), f"{field}.source.title")
        source_date = text(source.get("date"), f"{field}.source.date")
        if not source_label:
            issues.append(f"Record the source title for evidence item {index + 1}.")
        if not source_date:
            issues.append(f"Record the source date for evidence item {index + 1}.")
        source_url = text(source.get("url"), f"{field}.source.url", maximum=2_000)
        if source_url and not re.match(r"^https?://", source_url, re.I):
            raise ReportError(f"{field}.source.url must be HTTP or HTTPS")
        citation = " | ".join(value for value in (source_label, source_date, source_url) if value) or "No source recorded"
        description = text(item.get("description"), f"{field}.description", required=True)
        evidence_rows.append([f"{evidence_id}\n{description}" if evidence_id else description,
                              status.replace("_", " ").title(), transaction_status.replace("_", " ").title(), citation])
    review_flags = {
        "review_confirmed": "the full report",
        "material_facts_confirmed": "all material facts and prior supplied facts",
        "reliance_and_conflicts_confirmed": "reliance, independence and conflicts",
        "inspection_scope_confirmed": "the inspection scope and limitations",
        "tax_and_costs_confirmed": "tax and cost treatment",
        "signatory_qualified_confirmed": "the signatory's qualifications and authority",
    }
    for field, label in review_flags.items():
        if professional_review.get(field) is not True:
            issues.append(f"The qualified valuer has not confirmed {label}.")
    if not text(professional_review.get("confirmed_by"), "professional_review.confirmed_by"):
        issues.append("Record who completed the full professional review.")
    if not text(professional_review.get("qualifications"), "professional_review.qualifications"):
        issues.append("Record the reviewer's relevant qualifications.")
    if all(professional_review.get(field) is True for field in review_flags) \
            and text(professional_review.get("confirmed_by"), "professional_review.confirmed_by") \
            and text(professional_review.get("qualifications"), "professional_review.qualifications"):
        receipt = professional_review.get("confirmation_receipt")
        receipt_valid = (
            isinstance(receipt, dict)
            and isinstance(receipt.get("receipt_id"), str)
            and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", receipt["receipt_id"], re.I)
            and bool(text(receipt.get("conversation_id"), "professional_review.confirmation_receipt.conversation_id"))
            and bool(text(receipt.get("confirmed_at"), "professional_review.confirmation_receipt.confirmed_at"))
            and isinstance(receipt.get("payload_digest"), str)
            and re.fullmatch(r"[0-9a-f]{64}", receipt["payload_digest"])
        )
        if receipt_valid:
            strict_date(text(receipt.get("confirmed_at"), "professional_review.confirmation_receipt.confirmed_at"),
                        "professional_review.confirmation_receipt.confirmed_at")
        else:
            issues.append("Record the valuer confirmation receipt (estate_valuation_confirm_final) before finalising the report.")
    review_date = text(professional_review.get("confirmed_at"), "professional_review.confirmed_at")
    if not review_date:
        issues.append("Record when the full professional review was completed.")
    else:
        strict_date(review_date, "professional_review.confirmed_at")
    selected_method_ids = list_value(professional_review.get("selected_method_ids"),
                                     "professional_review.selected_method_ids", maximum=20)
    if not selected_method_ids or any(not isinstance(item, str) or not item.strip() for item in selected_method_ids):
        issues.append("Select at least one supported valuation method for the full professional review.")
    photos = list_value(payload.get("photos"), "photos", maximum=30)
    for index, item in enumerate(photos):
        if not isinstance(item, dict):
            raise ReportError(f"photos[{index}] must be an object")
        if not text(item.get("source"), f"photos[{index}].source"):
            issues.append(f"Record the source for photo {index + 1}.")
        photo_date = text(item.get("date"), f"photos[{index}].date")
        if not photo_date:
            issues.append(f"Record the date for photo {index + 1}.")
        else:
            strict_date(photo_date, f"photos[{index}].date")
        for field, label in (("permission_confirmed", "permission"), ("identity_confirmed", "property identity"),
                             ("current_relevance_confirmed", "current relevance")):
            if item.get(field) is not True:
                issues.append(f"Confirm {label} for photo {index + 1}.")
    if amount is None:
        issues.append("Confirm the valuation amount.")
    if valuation.get("confirmed") is not True:
        issues.append("The qualified valuer has not confirmed the conclusion.")
    if not text(valuation.get("confirmed_by"), "valuation.confirmed_by"):
        issues.append("Record who confirmed the valuation conclusion.")
    confirmed_at = text(valuation.get("confirmed_at"), "valuation.confirmed_at")
    if not confirmed_at:
        issues.append("Record when the valuation conclusion was confirmed.")
    else:
        strict_date(confirmed_at, "valuation.confirmed_at")
    is_final = not issues
    return {"assignment": assignment, "property": property_data, "valuation": valuation, "inspection": inspection,
            "professional_review": professional_review, "evidence_ids": evidence_ids, "evidence_rows": evidence_rows,
            "inspection_date_display": inspection_date_display,
            "dates": {"instruction": instruction_date, "desktop_review": desktop_review_date,
                      "valuation": valuation_date, "report": report_date},
            "amount": amount, "currency": currency, "assumptions": assumptions}, issues, is_final


def build(payload: dict[str, Any], output: Path, external_calculations: dict[str, Any] | None = None) -> dict[str, Any]:
    if external_calculations is not None:
        validate_xml_text(external_calculations, "external calculations")
    validated, issues, is_final = validate(payload)
    assignment, property_data, valuation = validated["assignment"], validated["property"], validated["valuation"]
    dates, amount = validated["dates"], validated["amount"]
    calculations = external_calculations
    if calculations is not None:
        if calculations.get("version") != 1 or not isinstance(calculations.get("results"), list) or len(calculations["results"]) > 100:
            raise ReportError("external calculation results do not match the supported version 1 contract")
        operations = []
        supplied_results = []
        for index, item in enumerate(calculations["results"]):
            if not isinstance(item, dict) or not isinstance(item.get("inputs"), dict):
                raise ReportError(f"external calculation result {index + 1} has no reproducible inputs")
            if item.get("inputs_confirmed") is not True:
                raise ReportError(f"external calculation result {index + 1} has unconfirmed inputs")
            operations.append({"id": item.get("id"), "method": item.get("method"), "inputs_confirmed": True,
                               **item["inputs"]})
            supplied_results.append(item.get("result"))
        try:
            recomputed = calculate({"currency": calculations.get("currency", "EUR"), "operations": operations})
        except CalculationError as error:
            raise ReportError(f"external calculation inputs are invalid: {error}") from error
        if supplied_results != [item["result"] for item in recomputed["results"]]:
            raise ReportError("external calculation results do not match recomputed results")
        calculations = recomputed
    if calculations is None and payload.get("calculations"):
        try:
            calculations = calculate({"currency": valuation.get("currency", "EUR"), "operations": payload["calculations"]})
        except CalculationError as error:
            issues.append(f"Calculation schedule requires correction: {error}")
            is_final = False
    if not calculations or not calculations.get("results"):
        issues.append("Record a reproducible valuation analysis schedule.")
        is_final = False
    else:
        if str(calculations.get("currency", "")).strip() != validated["currency"]:
            issues.append("The calculation schedule currency does not match the valuation conclusion currency.")
        calculated_by_id = {str(item.get("id")): item for item in calculations["results"]}
        selected_ids = [item for item in validated["professional_review"].get("selected_method_ids", [])
                        if isinstance(item, str) and item.strip()]
        if len(selected_ids) != len(set(selected_ids)):
            issues.append("Selected valuation method identifiers must be unique.")
        for selected_id in selected_ids:
            selected = calculated_by_id.get(selected_id)
            if selected is None:
                issues.append(f"Selected valuation method {selected_id!r} has no calculation schedule.")
                continue
            if selected.get("method") == "area_conversion":
                issues.append("Area conversion cannot be the selected analytic valuation method.")
            refs = selected.get("inputs", {}).get("evidence_refs", [])
            if not isinstance(refs, list) or not refs:
                issues.append(f"Selected valuation method {selected_id!r} has no supporting evidence links.")
            elif any(ref not in validated["evidence_ids"] for ref in refs):
                issues.append(f"Selected valuation method {selected_id!r} refers to unknown evidence.")
        if not any(calculated_by_id.get(method_id, {}).get("method") != "area_conversion" for method_id in selected_ids):
            issues.append("Select at least one analytic valuation method, not only an area conversion.")
        sections = object_value(payload.get("sections", {}), "sections")
        methodology = text(sections.get("methodology"), "sections.methodology", maximum=12_000)
        reconciliation = text(sections.get("reconciliation"), "sections.reconciliation", maximum=12_000)
        if len(selected_ids) > 1 and not methodology and not reconciliation:
            issues.append("Explain how the selected valuation methods were weighted or reconciled.")
        if selected_ids and amount is not None:
            selected_result = calculated_by_id.get(selected_ids[-1], {}).get("result", {})
            indication = selected_result.get("indicated_value", selected_result.get("indicated_residual_value"))
            if indication is not None:
                # A negative residual indication is a finding to reconcile, not
                # a hard failure: valuation_calculations.residual reports it
                # numerically, so the report flags it as an issue instead.
                try:
                    indicated_amount = Decimal(str(indication))
                    if not indicated_amount.is_finite():
                        raise InvalidOperation("non-finite indication")
                except (InvalidOperation, ValueError):
                    issues.append("The selected method indication is not a finite number; correct the calculation schedule.")
                else:
                    if indicated_amount < 0:
                        issues.append("The selected method indicates a negative residual value; reconcile or correct the calculation schedule.")
                    elif (indicated_amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                            != amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                            and not reconciliation):
                        issues.append("Reconcile the confirmed valuation amount to the selected method indication.")
        if issues:
            is_final = False
    document = Document()
    configure_document(document, is_final, dates["report"])
    covering_letter = payload.get("covering_letter")
    add_covering_letter(document, covering_letter)
    title = "Property Valuation Report" if is_final else "Draft Property Valuation Report"
    title_paragraph = document.add_heading(title, 0)
    title_paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_format = title_paragraph.paragraph_format
    title_format.page_break_before = covering_letter is not None
    title_format.space_before = Pt(122)
    title_format.space_after = Pt(30)
    title_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    title_format.line_spacing = Pt(68)
    title_properties = title_paragraph._p.get_or_add_pPr()
    shading = OxmlElement("w:shd")
    shading.set(qn("w:fill"), "E1E1E1")
    # Paragraph shading precedes spacing and alignment in Word's property order.
    title_properties.insert_element_before(shading, "w:spacing", "w:ind", "w:jc")
    address = document.add_paragraph(text(property_data.get("address"), "property.address") or "Property address pending")
    address.alignment = WD_ALIGN_PARAGRAPH.CENTER
    address.runs[0].bold = True
    address.runs[0].font.size = Pt(14)
    address.paragraph_format.space_after = Pt(18)
    for label in (
        text(assignment.get("client_name"), "client name"),
        dates["report"],
    ):
        if label:
            document.add_paragraph(label).alignment = WD_ALIGN_PARAGRAPH.CENTER
    scope_heading = document.add_heading("Instructions and Scope", level=1)
    scope_heading.paragraph_format.page_break_before = True
    add_labelled(document, "Purpose of report", text(assignment.get("purpose"), "assignment.purpose"))
    if not is_final:
        paragraph = document.add_paragraph()
        paragraph.add_run("Draft status: ").bold = True
        paragraph.add_run("This report is incomplete and must not be signed or relied upon as a final valuation.")
        add_heading(document, "Items requiring confirmation", 2)
        for issue in dict.fromkeys(issues):
            document.add_paragraph(issue, style="List Bullet")
    scope_rows = [
        ["Client", text(assignment.get("client_name"), "client name") or "Not confirmed"],
        ["Addressee", text(assignment.get("addressee"), "addressee") or "Not confirmed"],
        ["Interest valued", text(property_data.get("interest"), "interest") or "Not confirmed"],
        ["Basis of value", text(valuation.get("basis"), "basis") or "Not confirmed"],
        ["Inspection date", validated["inspection_date_display"]],
    ]
    if dates["instruction"]:
        scope_rows.append(["Instruction date", dates["instruction"]])
    if dates["desktop_review"]:
        scope_rows.append(["Desktop review date", dates["desktop_review"]])
    scope_rows.extend([
        ["Valuation date", dates["valuation"] or "Not confirmed"],
        ["Report date", dates["report"] or "Not confirmed"],
    ])
    add_table(document, ["Item", "Details"], scope_rows, widths=[1.7, 4.9])
    add_heading(document, "Inspection")
    inspection_type = text(validated["inspection"].get("type"), "inspection.type") or "Not confirmed"
    add_labelled(document, "Inspection type", inspection_type.capitalize())
    limitations = text(validated["inspection"].get("limitations"), "inspection.limitations")
    if limitations:
        add_labelled(document, "Access and limitations", limitations)
    sections = object_value(payload.get("sections", {}), "sections")
    for key, label in (("location", "Location"), ("description", "Property Description"),
                       ("services", "Services"), ("tenure", "Tenure and Occupation"),
                       ("planning", "Planning and Statutory Matters"), ("condition", "Condition and Risk")):
        value = text(sections.get(key), f"sections.{key}")
        if value:
            add_heading(document, label)
            document.add_paragraph(value)
    add_heading(document, "Valuation Conclusion")
    currency = text(valuation.get("currency", "EUR"), "currency") or "EUR"
    add_table(document, ["Conclusion context", "Confirmed detail"], [
        ["Interest valued", text(property_data.get("interest"), "interest") or "Not confirmed"],
        ["Basis of value", text(valuation.get("basis"), "basis") or "Not confirmed"],
        ["Valuation date", dates["valuation"] or "Not confirmed"],
        ["Tax treatment", text(valuation.get("tax_treatment"), "tax treatment") or "Not confirmed"],
    ], widths=[2.2, 4.4])
    if amount is not None:
        symbol = "€" if currency == "EUR" else f"{currency} "
        rendered = f"{symbol}{amount:,.2f} ({amount_words(amount, currency)})"
        if not is_final:
            paragraph = document.add_paragraph()
            paragraph.add_run("Provisional supplied amount, not valuer-confirmed: ").bold = True
            paragraph.add_run(rendered)
        else:
            document.add_paragraph(rendered)
    else:
        document.add_paragraph("Valuation conclusion pending.")
    if is_final:
        add_labelled(document, "Confirmed by", text(valuation.get("confirmed_by"), "confirmed by"))
        add_labelled(document, "Confirmation date", text(valuation.get("confirmed_at"), "confirmed at"))
        review = validated["professional_review"]
        add_labelled(document, "Full report reviewed by", text(review.get("confirmed_by"), "review confirmed by"))
        add_labelled(document, "Reviewer qualifications", text(review.get("qualifications"), "review qualifications"))
        add_labelled(document, "Full review date", text(review.get("confirmed_at"), "review confirmation date"))
        document.add_paragraph("Professional review status: the qualified reviewer confirmed the full report and its material facts, methodology, reliance, conflicts, inspection scope, limitations, tax and cost treatment.")
        signature = document.add_paragraph("Signature  ____________________________________")
        signature.paragraph_format.space_before = Pt(18)
        signature.paragraph_format.keep_with_next = True
        signatory = text(review.get("signatory_name"), "signatory name") or text(review.get("confirmed_by"), "review confirmed by")
        title = text(review.get("signatory_title"), "signatory title") or text(review.get("qualifications"), "review qualifications")
        name_paragraph = document.add_paragraph(signatory)
        name_paragraph.paragraph_format.keep_with_next = True
        name_paragraph.runs[0].bold = True
        document.add_paragraph(title)
    evidence_rows = validated["evidence_rows"]
    standards = list_value(payload.get("standards"), "standards", maximum=20)
    appendix_number = 1
    if evidence_rows or standards or (calculations and calculations.get("results")):
        heading = document.add_heading(f"Appendix {appendix_number} Valuation Evidence", level=1)
        heading.paragraph_format.page_break_before = True
        appendix_number += 1
    if evidence_rows:
        add_heading(document, "Evidence", 2)
        add_table(document, ["Evidence", "Status", "Market status", "Source and date"], evidence_rows,
                  widths=[2.25, 1.0, 1.05, 2.3])
    if calculations and calculations.get("results"):
        add_heading(document, "Valuation Analysis", 2)
        methodology = text(sections.get("methodology"), "sections.methodology", maximum=12_000)
        if methodology:
            add_heading(document, "Methodology", 2)
            document.add_paragraph(methodology)
        document.add_paragraph("The following schedules reproduce the confirmed inputs and deterministic calculations used in the analysis.")
        for item in calculations["results"]:
            result = item.get("result", {})
            add_heading(document, str(item.get("id", "Calculation")).replace("_", " ").title(), 2)
            inputs = item.get("inputs", {})
            if isinstance(inputs, dict) and inputs:
                add_calculation_data(document, "Confirmed input", inputs, str(calculations.get("currency", "EUR")))
            if isinstance(result, dict):
                add_calculation_data(document, "Result", result, str(calculations.get("currency", "EUR")))
        reconciliation = text(sections.get("reconciliation"), "sections.reconciliation", maximum=12_000)
        if reconciliation:
            add_heading(document, "Reconciliation", 2)
            document.add_paragraph(reconciliation)
    if standards:
        add_heading(document, "Standards and Definitions", 2)
        for index, item in enumerate(standards):
            if not isinstance(item, dict):
                raise ReportError(f"standards[{index}] must be an object")
            label = text(item.get("title"), "standard title", required=True)
            version = text(item.get("version"), "standard version")
            url = text(item.get("url"), "standard url", maximum=2_000)
            verified = text(item.get("verified_date"), "verified date")
            document.add_paragraph(" | ".join(value for value in (label, version, verified, url) if value), style="List Bullet")
    heading = document.add_heading(f"Appendix {appendix_number} Assumptions and Limitations", level=1)
    heading.paragraph_format.page_break_before = True
    assumptions = validated["assumptions"]
    if assumptions:
        for item in assumptions:
            paragraph = document.add_paragraph(style="List Bullet")
            paragraph.add_run(text(item.get("text"), "assumption text"))
            paragraph.add_run(" [Confirmed]" if item.get("confirmed") is True else " [Confirmation pending]").italic = True
    else:
        document.add_paragraph("No assignment-specific assumptions have been recorded.")
    limitations = list_value(payload.get("limitations"), "limitations", maximum=60)
    for item in limitations:
        document.add_paragraph(text(item, "limitation", required=True), style="List Bullet")
    photos = list_value(payload.get("photos"), "photos", maximum=30)
    if photos:
        heading = document.add_heading(f"Appendix {appendix_number + 1} Photographs", level=1)
        heading.paragraph_format.page_break_before = True
        for index, item in enumerate(photos):
            if not isinstance(item, dict):
                raise ReportError(f"photos[{index}] must be an object")
            path = Path(text(item.get("path"), "photo path", required=True))
            if not path.is_file() or path.is_symlink() or path.stat().st_size > MAX_PHOTO_BYTES:
                raise ReportError(f"photo {index + 1} is unavailable or exceeds the size limit")
            if path.suffix.lower() not in {".png", ".jpg", ".jpeg"}:
                raise ReportError(f"photo {index + 1} has an unsupported format")
            # Re-encode through PIL so EXIF/GPS metadata from the original
            # photograph never reaches the shareable document. Orientation is
            # applied to the pixels first so rotated photos keep their shape.
            with PILImage.open(path) as image:
                image.load()
                oriented = ImageOps.exif_transpose(image)
                if oriented.width < 1 or oriented.height < 1:
                    raise ReportError(f"photo {index + 1} is unavailable or exceeds the size limit")
                buffer = io.BytesIO()
                if path.suffix.lower() in {".jpg", ".jpeg"}:
                    clean = oriented if oriented.mode in {"L", "RGB", "CMYK"} else oriented.convert("RGB")
                    clean.save(buffer, format="JPEG", quality=92)
                else:
                    clean = oriented.copy()
                    clean.save(buffer, format="PNG")
                width_pixels, height_pixels = clean.size
            buffer.seek(0)
            scale = min(6.1 / width_pixels, 5.0 / height_pixels)
            picture = document.add_picture(buffer, width=Inches(width_pixels * scale),
                                           height=Inches(height_pixels * scale))
            picture._inline.docPr.set("descr", text(item.get("alt_text"), "photo alt text") or f"Property photograph {index + 1}")
            document.paragraphs[-1].paragraph_format.keep_with_next = True
            caption_text = text(item.get("caption"), "photo caption") or f"Photograph {index + 1}"
            provenance = f"Source: {text(item.get('source'), 'photo source')} | Date: {text(item.get('date'), 'photo date')}"
            caption = document.add_paragraph(f"{caption_text}\n{provenance}")
            caption.alignment = WD_ALIGN_PARAGRAPH.CENTER
            caption.paragraph_format.keep_together = True
            caption.runs[0].italic = True
    output.parent.mkdir(parents=True, exist_ok=True)
    document.save(output)
    return {"ok": True, "status": "final" if is_final else "draft", "output": str(output), "issues": list(dict.fromkeys(issues))}


def load_json(path: Path) -> dict[str, Any]:
    if not path.is_file() or path.stat().st_size > MAX_INPUT_BYTES:
        raise ReportError("input JSON is unavailable or exceeds 5 MiB")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ReportError(f"could not read input JSON: {error}") from error
    if not isinstance(value, dict):
        raise ReportError("input JSON must be an object")
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description="Build a structured property valuation report in Word format.")
    parser.add_argument("input", type=Path, help="report JSON input")
    parser.add_argument("output", type=Path, help="output .docx path")
    parser.add_argument("--calculations", type=Path, help="optional calculation results JSON")
    args = parser.parse_args()
    if args.output.suffix.lower() != ".docx":
        print(json.dumps({"ok": False, "error": "output must use the .docx extension"}), file=sys.stderr)
        return 2
    try:
        payload = load_json(args.input)
        external = load_json(args.calculations) if args.calculations else None
        result = build(payload, args.output, external)
    except (ReportError, CalculationError, OSError) as error:
        print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Package a timestamped property transcript as a searchable source PDF."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from xml.sax.saxutils import escape

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import KeepTogether, Paragraph, SimpleDocTemplate

# Leave space for the title and source notes within the estate text budget.
MAX_SOURCE_CHARACTERS = 75_000
MAX_SEGMENTS = 5_000
MAX_DURATION_SECONDS = 4 * 60 * 60


def timestamp(seconds: float) -> str:
    minutes, remainder = divmod(round(seconds * 1000), 60_000)
    return f"{minutes:02}:{remainder / 1000:06.3f}"


def source_lines(value: object) -> list[tuple[str, str]]:
    if not isinstance(value, dict) or not isinstance(value.get("segments"), list):
        raise ValueError("Supply a transcript JSON object with a segments array.")
    if len(value["segments"]) > MAX_SEGMENTS:
        raise ValueError(f"The transcript has more than {MAX_SEGMENTS} segments; split it at segment boundaries.")
    lines = []
    previous_start = -1
    block_start = block_end = 0
    block: list[str] = []
    for segment in value["segments"]:
        if not isinstance(segment, dict) or not isinstance(segment.get("text"), str):
            raise ValueError("Each transcript segment needs text and numeric start and end times.")
        start, end = segment.get("start"), segment.get("end")
        if (
            type(start) not in (int, float) or type(end) not in (int, float)
            or not math.isfinite(start) or not math.isfinite(end)
            or start < 0 or end < start or start < previous_start
            or end > MAX_DURATION_SECONDS
        ):
            raise ValueError("Transcript times must be finite seconds in start-time order.")
        previous_start = start
        text = " ".join(segment["text"].split())
        if not text:
            continue
        # Segment boundaries can split a room measurement mid-phrase.
        if block and start - block_start >= 25 and block[-1].endswith((".", "!", "?")):
            lines.append((f"{timestamp(block_start)} - {timestamp(block_end)}", " ".join(block)))
            block = []
        if not block:
            block_start = start
        block.append(text)
        block_end = end
    if block:
        lines.append((f"{timestamp(block_start)} - {timestamp(block_end)}", " ".join(block)))
    if not lines:
        raise ValueError("The transcript contains no speech text.")
    if sum(len(time) + len(text) + 2 for time, text in lines) > MAX_SOURCE_CHARACTERS:
        raise ValueError("Split the transcript into separate source files at segment boundaries, keeping the original timestamps.")
    return lines


def write_source(recording: str, lines: list[tuple[str, str]], out: Path) -> None:
    styles = getSampleStyleSheet()
    story = [
        Paragraph("Property voice note transcript", styles["Title"]),
        Paragraph(f"<b>Recording</b> {escape(recording)}", styles["BodyText"]),
        Paragraph("Speech transcript for fact review. Check uncertain wording and figures against the recording before confirming property facts.", styles["BodyText"]),
    ]
    for time, text in lines:
        story.append(KeepTogether([Paragraph(f"<b>{time}</b> &nbsp; {escape(text)}", styles["BodyText"])]))
    out.parent.mkdir(parents=True, exist_ok=True)
    document = SimpleDocTemplate(
        str(out), pagesize=A4, title="Property voice note transcript",
        leftMargin=20 * mm, rightMargin=20 * mm, topMargin=18 * mm, bottomMargin=18 * mm,
    )
    document.build(story)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("transcript", type=Path)
    parser.add_argument("--recording", required=True, help="Original audio filename")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    if args.out.suffix.lower() != ".pdf":
        parser.error("--out must end in .pdf")
    try:
        lines = source_lines(json.loads(args.transcript.read_text(encoding="utf-8")))
        write_source(Path(args.recording).name, lines, args.out)
    except (OSError, ValueError, ArithmeticError) as error:
        # ArithmeticError covers OverflowError from extreme timestamp values.
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Checkpoint bounded valuation-report sections and build an atomic Word draft."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import sys
import tempfile
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from build_valuation_report import CalculationError, ReportError, build, load_json, validate_xml_text

VERSION = 1
MAX_SECTION_BYTES = 512 * 1024
MAX_REPORT_BYTES = 5 * 1024 * 1024
MAX_BATCH_BYTES = MAX_REPORT_BYTES + MAX_SECTION_BYTES
OBJECT_SECTIONS = frozenset(
    {
        "assignment",
        "property",
        "dates",
        "inspection",
        "sections",
        "valuation",
        "professional_review",
        "private_metadata",
    }
)
OBJECT_OR_TEXT_SECTIONS = frozenset({"covering_letter"})
LIST_SECTIONS = frozenset({"evidence", "calculations", "assumptions", "limitations", "standards", "photos"})
ALLOWED_SECTIONS = OBJECT_SECTIONS | OBJECT_OR_TEXT_SECTIONS | LIST_SECTIONS
CORE_SECTIONS = frozenset({"assignment", "property", "dates", "inspection", "sections"})
REPORT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
SHA256 = re.compile(r"^[a-f0-9]{64}$")


class StageError(ValueError):
    """A staged report cannot be safely read or updated."""


def utc_now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encoded(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")


def state_directory(path: Path, *, create: bool = False) -> Path:
    if path.exists() and (path.is_symlink() or not path.is_dir()):
        raise StageError("work directory must be a real directory, not a file or symbolic link")
    if create:
        path.mkdir(parents=True, exist_ok=True)
    if not path.is_dir():
        raise StageError("work directory has not been initialised")
    return path


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.parent.is_symlink() or (path.exists() and path.is_symlink()):
        raise StageError("staged report files must not be symbolic links")
    descriptor, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def report_lock(work: Path, *, exclusive: bool) -> Any:
    path = work / ".lock"
    if path.exists() and path.is_symlink():
        raise StageError("staged report lock must not be a symbolic link")
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield
    finally:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def manifest_path(work: Path) -> Path:
    return work / "manifest.json"


def load_manifest(work: Path) -> dict[str, Any]:
    path = manifest_path(state_directory(work))
    if not path.is_file() or path.is_symlink() or path.stat().st_size > MAX_SECTION_BYTES:
        raise StageError("staged report manifest is unavailable or invalid")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise StageError(f"could not read staged report manifest: {error}") from error
    if not isinstance(value, dict) or value.get("version") != VERSION or not isinstance(value.get("sections"), dict):
        raise StageError("staged report manifest uses an unsupported format")
    report_id = value.get("reportId")
    if not isinstance(report_id, str) or not REPORT_ID.fullmatch(report_id):
        raise StageError("staged report manifest has an invalid report id")
    return value


def safe_section_name(section: str) -> str:
    if section not in ALLOWED_SECTIONS:
        raise StageError(f"unknown report section {section!r}")
    return section


def validate_section_value(value: Any, section: str) -> bytes:
    if section in OBJECT_SECTIONS and not isinstance(value, dict):
        raise StageError(f"{section} must be a JSON object")
    if section in OBJECT_OR_TEXT_SECTIONS and not isinstance(value, (dict, str)):
        raise StageError(f"{section} must be a JSON object or string")
    if section in LIST_SECTIONS and not isinstance(value, list):
        raise StageError(f"{section} must be a JSON array")
    try:
        validate_xml_text(value, section)
    except ReportError as error:
        raise StageError(str(error)) from error
    data = encoded(value)
    if len(data) > MAX_SECTION_BYTES:
        raise StageError(f"normalised {section} JSON exceeds 512 KiB")
    return data


def load_json_file(path: Path, *, maximum: int, description: str) -> Any:
    if not path.is_file() or path.is_symlink() or path.stat().st_size > maximum:
        raise StageError(f"{description} is unavailable, is a symbolic link or exceeds its size limit")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise StageError(f"could not read {description}: {error}") from error


def load_section_input(path: Path, section: str) -> bytes:
    value = load_json_file(path, maximum=MAX_SECTION_BYTES, description="section JSON")
    return validate_section_value(value, section)


def load_batch_input(path: Path) -> dict[str, bytes]:
    value = load_json_file(path, maximum=MAX_BATCH_BYTES, description="report sections JSON")
    if not isinstance(value, dict) or not value:
        raise StageError("report sections JSON must be a non-empty object keyed by section name")
    unknown = sorted(set(value) - ALLOWED_SECTIONS)
    if unknown:
        raise StageError(f"report sections JSON contains unknown sections: {', '.join(unknown)}")
    return {name: validate_section_value(section_value, name) for name, section_value in value.items()}


def section_path(work: Path, section: str, checksum: str) -> Path:
    if not SHA256.fullmatch(checksum):
        raise StageError(f"manifest checksum for {section} is invalid")
    return work / "sections" / f"{safe_section_name(section)}-{checksum}.json"


def verify_and_assemble(work: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    for name, metadata in manifest["sections"].items():
        safe_section_name(name)
        if not isinstance(metadata, dict) or not isinstance(metadata.get("sha256"), str):
            raise StageError(f"manifest metadata for {name} is invalid")
        checksum = metadata["sha256"]
        path = section_path(work, name, checksum)
        if not path.is_file() or path.is_symlink() or path.stat().st_size > MAX_SECTION_BYTES:
            raise StageError(f"staged section {name} is unavailable or invalid")
        data = path.read_bytes()
        if digest(data) != checksum:
            raise StageError(f"staged section {name} changed outside the staging helper; put it again")
        try:
            value = json.loads(data)
        except json.JSONDecodeError as error:
            raise StageError(f"staged section {name} is unreadable: {error}") from error
        if name != "private_metadata":
            payload[name] = value
    if len(encoded(payload)) > MAX_REPORT_BYTES:
        raise StageError("assembled report input exceeds 5 MiB")
    return payload


def summary(work: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    verify_and_assemble(work, manifest)
    present = sorted(manifest["sections"])
    missing = sorted(CORE_SECTIONS - set(present))
    return {
        "ok": True,
        "reportId": manifest["reportId"],
        "sections": present,
        "missingCoreSections": missing,
        "readyForDraft": not missing,
        "updatedAt": manifest.get("updatedAt"),
    }


def manifest_generation(manifest: dict[str, Any]) -> tuple[str, tuple[tuple[str, str], ...]]:
    sections: list[tuple[str, str]] = []
    for name, metadata in manifest["sections"].items():
        checksum = metadata.get("sha256") if isinstance(metadata, dict) else None
        if not isinstance(checksum, str) or not SHA256.fullmatch(checksum):
            raise StageError(f"manifest checksum for {name} is invalid")
        sections.append((name, checksum))
    return manifest["reportId"], tuple(sorted(sections))


def new_manifest(report_id: str) -> dict[str, Any]:
    now = utc_now()
    return {
        "version": VERSION,
        "reportId": report_id,
        "createdAt": now,
        "updatedAt": now,
        "sections": {},
    }


def initialise(work: Path, report_id: str) -> dict[str, Any]:
    if not REPORT_ID.fullmatch(report_id):
        raise StageError("report id must be an opaque 1 to 128 character identifier")
    work = state_directory(work, create=True)
    with report_lock(work, exclusive=True):
        path = manifest_path(work)
        if path.exists():
            manifest = load_manifest(work)
            if manifest["reportId"] != report_id:
                raise StageError("work directory already belongs to another report id")
            return summary(work, manifest)
        manifest = new_manifest(report_id)
        atomic_write(path, encoded(manifest))
        return summary(work, manifest)


def publish_sections(
    work: Path,
    updates: dict[str, bytes],
    *,
    report_id: str | None = None,
    create: bool = False,
) -> dict[str, Any]:
    work = state_directory(work, create=create)
    with report_lock(work, exclusive=True):
        path = manifest_path(work)
        if path.exists():
            manifest = load_manifest(work)
            if report_id is not None and manifest["reportId"] != report_id:
                raise StageError("work directory already belongs to another report id")
            prospective = verify_and_assemble(work, manifest)
        else:
            if not create or report_id is None:
                raise StageError("staged report manifest is unavailable or invalid")
            manifest = new_manifest(report_id)
            prospective = {}

        for name, data in updates.items():
            if name != "private_metadata":
                prospective[name] = json.loads(data)
        if len(encoded(prospective)) > MAX_REPORT_BYTES:
            raise StageError("assembled report input exceeds 5 MiB")

        previous = {name: manifest["sections"].get(name) for name in updates}
        for name, data in updates.items():
            checksum = digest(data)
            section_file = section_path(work, name, checksum)
            if section_file.exists():
                if section_file.is_symlink() or section_file.read_bytes() != data:
                    raise StageError(f"content-addressed checkpoint for {name} is invalid")
            else:
                atomic_write(section_file, data)
            manifest["sections"][name] = {"sha256": checksum, "bytes": len(data)}

        manifest["updatedAt"] = utc_now()
        atomic_write(path, encoded(manifest))
        for name, metadata in previous.items():
            checksum = metadata.get("sha256") if isinstance(metadata, dict) else None
            if checksum and checksum != manifest["sections"][name]["sha256"]:
                with suppress(OSError):
                    section_path(work, name, checksum).unlink(missing_ok=True)
        return summary(work, manifest)


def put(work: Path, section: str, input_path: Path) -> dict[str, Any]:
    section = safe_section_name(section)
    result = publish_sections(work, {section: load_section_input(input_path, section)})
    return {**result, "updatedSection": section}


def checkpoint(work: Path, input_path: Path, report_id: str) -> dict[str, Any]:
    if not REPORT_ID.fullmatch(report_id):
        raise StageError("report id must be an opaque 1 to 128 character identifier")
    updates = load_batch_input(input_path)
    result = publish_sections(work, updates, report_id=report_id, create=True)
    return {**result, "updatedSections": sorted(updates)}


def output_fingerprint(path: Path) -> tuple[int, int, int] | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    return (stat.st_ino, stat.st_size, stat.st_mtime_ns)


def build_report(work: Path, output: Path, calculation_path: Path | None) -> dict[str, Any]:
    if output.suffix.lower() != ".docx":
        raise StageError("output must use the .docx extension")
    work = state_directory(work)
    with report_lock(work, exclusive=False):
        manifest = load_manifest(work)
        payload = verify_and_assemble(work, manifest)
        generation = manifest_generation(manifest)
        initial_output = output_fingerprint(output)
    missing = sorted(CORE_SECTIONS - set(payload))
    if missing:
        raise StageError(f"checkpoint the core report sections before building: {', '.join(missing)}")
    external = load_json(calculation_path) if calculation_path else None
    output.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(prefix=f".{output.stem}.", suffix=".docx", dir=output.parent)
    os.close(descriptor)
    temporary = Path(temporary_name)
    temporary.unlink(missing_ok=True)
    try:
        result = build(payload, temporary, external)
        # Exclusive lock makes the generation+output verification and the
        # replace atomic against other staged builds: a concurrent build that
        # already replaced the output is detected instead of silently
        # overwritten last-writer-wins.
        with report_lock(work, exclusive=True):
            current = load_manifest(work)
            verify_and_assemble(work, current)
            if manifest_generation(current) != generation:
                raise StageError(
                    "staged report changed while the document was being generated; retry build to use the latest checkpoints"
                )
            if output_fingerprint(output) != initial_output:
                raise StageError(
                    "output changed while the document was being generated; retry build"
                )
            os.replace(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)
    return {
        **result,
        "output": str(output),
        "reportId": manifest["reportId"],
        "stagedSections": sorted(manifest["sections"]),
    }


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description="Checkpoint report sections and safely retry Word generation.")
    commands = result.add_subparsers(dest="command", required=True)
    initialise_parser = commands.add_parser("init", help="initialise an empty private report work directory")
    initialise_parser.add_argument("work", type=Path)
    initialise_parser.add_argument("--report-id", required=True)
    put_parser = commands.add_parser("put", help="validate and checkpoint one report section")
    put_parser.add_argument("work", type=Path)
    put_parser.add_argument("section", choices=sorted(ALLOWED_SECTIONS))
    put_parser.add_argument("input", type=Path)
    checkpoint_parser = commands.add_parser(
        "checkpoint", help="validate and atomically checkpoint several report sections"
    )
    checkpoint_parser.add_argument("work", type=Path)
    checkpoint_parser.add_argument("input", type=Path)
    checkpoint_parser.add_argument("--report-id", required=True)
    status_parser = commands.add_parser("status", help="verify checkpoints and report staged progress")
    status_parser.add_argument("work", type=Path)
    build_parser = commands.add_parser("build", help="atomically generate Word from current checkpoints")
    build_parser.add_argument("work", type=Path)
    build_parser.add_argument("output", type=Path)
    build_parser.add_argument("--calculations", type=Path)
    return result


def main() -> int:
    args = parser().parse_args()
    try:
        if args.command == "init":
            result = initialise(args.work, args.report_id)
        elif args.command == "put":
            result = put(args.work, args.section, args.input)
        elif args.command == "checkpoint":
            result = checkpoint(args.work, args.input, args.report_id)
        elif args.command == "status":
            work = state_directory(args.work)
            with report_lock(work, exclusive=False):
                manifest = load_manifest(work)
                result = summary(work, manifest)
        else:
            result = build_report(args.work, args.output, args.calculations)
    except (StageError, ReportError, CalculationError, OSError) as error:
        print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

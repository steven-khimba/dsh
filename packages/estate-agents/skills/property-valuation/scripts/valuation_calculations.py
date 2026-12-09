#!/usr/bin/env python3
"""Deterministic property valuation calculations over JSON inputs."""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import tempfile
from decimal import ROUND_HALF_UP, Decimal, DecimalException, InvalidOperation, getcontext
from pathlib import Path
from typing import Any

getcontext().prec = 34
MAX_INPUT_BYTES = 5 * 1024 * 1024
CENT = Decimal("0.01")
AREA_FACTORS = {
    ("sqm", "sqft"): Decimal("10.763910416709722"),
    ("sqft", "sqm"): Decimal("0.09290304"),
    ("hectare", "acre"): Decimal("2.471053814671653"),
    ("acre", "hectare"): Decimal("0.40468564224"),
}
EVIDENCE_STATUSES = {"completed_sale", "asking_price", "agreed_sale", "letting", "asking_rent"}
INPUT_FIELDS = {
    "area_conversion": ("value", "from_unit", "to_unit"),
    "comparable_analysis": ("subject_area", "area_unit", "comparables", "selected_rate"),
    "income_capitalisation": ("net_annual_rent", "yield_percent"),
    "discounted_cash_flow": ("discount_rate_percent", "cash_flows", "terminal_value", "terminal_period"),
    "residual": ("gross_development_value", "costs", "developer_profit"),
    "cost_approach": ("area", "area_unit", "cost_rate", "other_costs", "depreciation"),
}


class CalculationError(ValueError):
    pass


def decimal(value: Any, label: str, *, positive: bool = False, non_negative: bool = False) -> Decimal:
    if isinstance(value, bool) or value is None:
        raise CalculationError(f"{label} must be a decimal value")
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError) as error:
        raise CalculationError(f"{label} must be a decimal value") from error
    if not result.is_finite():
        raise CalculationError(f"{label} must be finite")
    if positive and result <= 0:
        raise CalculationError(f"{label} must be greater than zero")
    if non_negative and result < 0:
        raise CalculationError(f"{label} must not be negative")
    return result


def money(value: Decimal) -> str:
    return format(value.quantize(CENT, rounding=ROUND_HALF_UP), "f")


def number(value: Decimal) -> str:
    return format(value.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP), "f")


def area_conversion(op: dict[str, Any]) -> dict[str, Any]:
    value = decimal(op.get("value"), "value", non_negative=True)
    source, target = str(op.get("from_unit", "")).lower(), str(op.get("to_unit", "")).lower()
    if source == target and source in {"sqm", "sqft", "hectare", "acre"}:
        converted = value
    else:
        factor = AREA_FACTORS.get((source, target))
        if factor is None:
            raise CalculationError(f"unsupported area conversion: {source} to {target}")
        converted = value * factor
    return {"value": number(converted), "unit": target, "formula": f"{value} {source} converted to {target}"}


def comparable_analysis(op: dict[str, Any]) -> dict[str, Any]:
    subject_area = decimal(op.get("subject_area"), "subject_area", positive=True)
    area_unit = str(op.get("area_unit", "")).lower()
    if area_unit not in {"sqm", "sqft", "hectare", "acre"}:
        raise CalculationError("area_unit must be sqm, sqft, hectare or acre")
    comparables = op.get("comparables")
    if not isinstance(comparables, list) or not comparables:
        raise CalculationError("comparables must contain at least one item")
    rows, rates = [], []
    for index, item in enumerate(comparables):
        if not isinstance(item, dict):
            raise CalculationError(f"comparables[{index}] must be an object")
        status = item.get("evidence_status")
        if status not in EVIDENCE_STATUSES:
            raise CalculationError(f"comparables[{index}].evidence_status is invalid")
        price = decimal(item.get("price"), f"comparables[{index}].price", positive=True)
        area = decimal(item.get("area"), f"comparables[{index}].area", positive=True)
        adjustments = item.get("adjustments_percent", [])
        if not isinstance(adjustments, list):
            raise CalculationError(f"comparables[{index}].adjustments_percent must be an array")
        total_adjustment = sum((decimal(v, "adjustments_percent") for v in adjustments), Decimal(0))
        if total_adjustment <= -100:
            raise CalculationError(f"comparables[{index}] adjustments must leave a positive rate")
        base_rate = price / area
        adjusted_rate = base_rate * (1 + total_adjustment / 100)
        rates.append(adjusted_rate)
        rows.append({"id": str(item.get("id", f"comparable-{index + 1}")), "evidence_status": status,
                     "base_rate": money(base_rate), "total_adjustment_percent": number(total_adjustment),
                     "adjusted_rate": money(adjusted_rate)})
    mean_rate = sum(rates, Decimal(0)) / len(rates)
    median_rate = Decimal(str(statistics.median(rates)))
    selected = decimal(op["selected_rate"], "selected_rate", positive=True) if "selected_rate" in op else median_rate
    return {"area_unit": area_unit, "comparables": rows, "mean_rate": money(mean_rate),
            "median_rate": money(median_rate), "selected_rate": money(selected),
            "indicated_value": money(subject_area * selected),
            "formula": "subject area x selected rate; asking and completed evidence remain separately labelled"}


def income_capitalisation(op: dict[str, Any]) -> dict[str, Any]:
    rent = decimal(op.get("net_annual_rent"), "net_annual_rent", non_negative=True)
    yield_percent = decimal(op.get("yield_percent"), "yield_percent", positive=True)
    if yield_percent >= 100:
        raise CalculationError("yield_percent must be below 100")
    return {"indicated_value": money(rent / (yield_percent / 100)),
            "formula": "net annual rent / (yield percent / 100)"}


def discounted_cash_flow(op: dict[str, Any]) -> dict[str, Any]:
    rate = decimal(op.get("discount_rate_percent"), "discount_rate_percent", non_negative=True) / 100
    flows = op.get("cash_flows")
    if not isinstance(flows, list) or not flows:
        raise CalculationError("cash_flows must contain at least one item")
    rows, periods, total = [], set(), Decimal(0)
    for index, item in enumerate(flows):
        if not isinstance(item, dict):
            raise CalculationError(f"cash_flows[{index}] must be an object")
        period = item.get("period")
        if isinstance(period, bool) or not isinstance(period, int) or period < 0 or period > 10_000 or period in periods:
            raise CalculationError("cash flow periods must be unique integers within the supported numeric range (0 to 10000)")
        periods.add(period)
        amount = decimal(item.get("amount"), f"cash_flows[{index}].amount")
        present = amount / ((1 + rate) ** period)
        total += present
        rows.append({"period": str(period), "amount": money(amount), "present_value": money(present)})
    terminal_present = None
    if op.get("terminal_value") is not None:
        terminal = decimal(op["terminal_value"], "terminal_value", non_negative=True)
        period = op.get("terminal_period")
        if isinstance(period, bool) or not isinstance(period, int) or period < 0 or period > 10_000:
            raise CalculationError("terminal_period must be within the supported numeric range (0 to 10000)")
        terminal_present = terminal / ((1 + rate) ** period)
        total += terminal_present
    return {"cash_flows": rows, "terminal_present_value": money(terminal_present) if terminal_present is not None else None,
            "indicated_value": money(total),
            "formula": "sum of discounted cash flows plus discounted terminal value"}


def residual(op: dict[str, Any]) -> dict[str, Any]:
    gross = decimal(op.get("gross_development_value"), "gross_development_value", non_negative=True)
    costs = op.get("costs")
    if not isinstance(costs, list):
        raise CalculationError("costs must be an array")
    total_costs = sum((decimal(v, "costs", non_negative=True) for v in costs), Decimal(0))
    profit = decimal(op.get("developer_profit"), "developer_profit", non_negative=True)
    return {"gross_development_value": money(gross), "total_costs": money(total_costs),
            "developer_profit": money(profit), "indicated_residual_value": money(gross - total_costs - profit),
            "formula": "gross development value - total costs - developer profit"}


def cost_approach(op: dict[str, Any]) -> dict[str, Any]:
    area = decimal(op.get("area"), "area", positive=True)
    area_unit = str(op.get("area_unit", "")).lower()
    if area_unit not in {"sqm", "sqft", "hectare", "acre"}:
        raise CalculationError("area_unit must be sqm, sqft, hectare or acre")
    rate = decimal(op.get("cost_rate"), "cost_rate", non_negative=True)
    other = decimal(op.get("other_costs", 0), "other_costs", non_negative=True)
    depreciation = decimal(op.get("depreciation", 0), "depreciation", non_negative=True)
    return {"area_unit": area_unit, "replacement_cost": money(area * rate), "other_costs": money(other),
            "depreciation": money(depreciation), "indicated_value": money(area * rate + other - depreciation),
            "formula": "area x cost rate + other costs - depreciation"}


METHODS = {"area_conversion": area_conversion, "comparable_analysis": comparable_analysis,
           "income_capitalisation": income_capitalisation, "discounted_cash_flow": discounted_cash_flow,
           "residual": residual, "cost_approach": cost_approach}


def calculate(payload: dict[str, Any]) -> dict[str, Any]:
    operations = payload.get("operations")
    if not isinstance(operations, list) or not operations or len(operations) > 100:
        raise CalculationError("operations must contain between 1 and 100 calculations")
    results, ids = [], set()
    for index, op in enumerate(operations):
        if not isinstance(op, dict):
            raise CalculationError(f"operations[{index}] must be an object")
        operation_id = str(op.get("id", "")).strip()
        if not operation_id or len(operation_id) > 80 or operation_id in ids:
            raise CalculationError("each calculation needs a unique id of at most 80 characters")
        ids.add(operation_id)
        if op.get("inputs_confirmed") is not True:
            raise CalculationError("inputs_confirmed must be true before a calculation can be relied upon")
        method = str(op.get("method", ""))
        if method not in METHODS:
            raise CalculationError(f"unsupported calculation method: {method}")
        inputs = {key: op[key] for key in INPUT_FIELDS[method] if key in op}
        if "evidence_refs" in op:
            refs = op["evidence_refs"]
            if not isinstance(refs, list) or not refs or any(not isinstance(ref, str) or not ref.strip() for ref in refs):
                raise CalculationError("evidence_refs must be a non-empty array of identifiers when supplied")
            inputs["evidence_refs"] = refs
        try:
            result = METHODS[method](op)
        except CalculationError:
            raise
        except (DecimalException, ArithmeticError, OverflowError) as error:
            raise CalculationError(f"{operation_id} exceeds the supported numeric range") from error
        results.append({"id": operation_id, "method": method, "inputs_confirmed": True,
                        "inputs": inputs, "result": result})
    return {"version": 1, "currency": str(payload.get("currency", "EUR")), "results": results}


def load_json(path: Path) -> dict[str, Any]:
    if not path.is_file() or path.stat().st_size > MAX_INPUT_BYTES:
        raise CalculationError("input JSON is unavailable or exceeds 5 MiB")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise CalculationError(f"could not read JSON input: {error}") from error
    if not isinstance(value, dict):
        raise CalculationError("input JSON must be an object")
    return value


def write_atomic(path: Path, encoded: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Run deterministic property valuation calculations from JSON.")
    parser.add_argument("input", type=Path, help="JSON containing currency and operations")
    parser.add_argument("--output", type=Path, help="write results to JSON; stdout is used by default")
    args = parser.parse_args()
    try:
        result = calculate(load_json(args.input))
    except CalculationError as error:
        print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
        return 2
    encoded = json.dumps(result, indent=2, ensure_ascii=False) + "\n"
    if args.output:
        try:
            write_atomic(args.output, encoded)
        except OSError as error:
            raise CalculationError(f"could not write JSON output: {error}") from error
    else:
        print(encoded, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

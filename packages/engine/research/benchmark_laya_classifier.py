#!/usr/bin/env python3
"""Aggregate-only Laya benchmark for reviewed Saldo classifications.

The reviewed dataset and all inference remain local. Output contains only
aggregate metrics: never descriptions, category names, identifiers, prompts, or
per-row predictions. Install Laya in a private environment outside the repo.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time


CLASSIFICATIONS = {
    "expense": "Money spent on a purchase, service, fee, bill, or other consumption. Despesa ou consumo.",
    "income": "Money received as salary, revenue, benefit, reimbursement, or other income. Receita recebida.",
    "internal_transfer": "Movement between accounts owned by the same person, with no income or expense. Transferência entre contas próprias.",
    "investment": "Purchase, redemption, yield, or movement of an investment asset. Investimento ou resgate.",
    "debt_payment": "Payment or settlement of a credit-card bill, loan, or other debt. Pagamento de dívida ou fatura.",
    "other": "None of the other economic types can be established. Outro ou indeterminado.",
}


def ratio(numerator: float, denominator: float):
    return round(numerator / denominator, 4) if denominator else None


def wilson_lower_bound(successes: int, total: int, z: float = 1.959963984540054):
    if not total:
        return None
    proportion = successes / total
    denominator = 1 + z * z / total
    center = proportion + z * z / (2 * total)
    adjustment = z * math.sqrt((proportion * (1 - proportion) + z * z / (4 * total)) / total)
    return round(max(0, (center - adjustment) / denominator), 4)


def amount_bucket(value: float) -> str:
    amount = abs(value)
    if amount < 10:
        return "under_10"
    if amount < 50:
        return "10_to_49"
    if amount < 200:
        return "50_to_199"
    if amount < 1_000:
        return "200_to_999"
    if amount < 5_000:
        return "1000_to_4999"
    return "5000_plus"


def state(row: dict, include_source: bool) -> dict:
    features = row["features"]
    result = {
        "description": features["description"][:500],
        "amount_bucket": amount_bucket(float(features["amount"])),
        "account_type": features["accountType"],
        "transaction_direction": features["transactionType"],
        "payment_rail": features.get("rail"),
    }
    if include_source:
        result["original_bank_category"] = None if features["hasOverride"] else features["category"]
    return result


def ordered(values: list[str], order: str) -> list[str]:
    if order == "alphabetical":
        return sorted(values)
    return sorted(values, key=lambda value: hashlib.sha256(f"laya-order:{value}".encode()).hexdigest())


def questions(categories: list[str], order: str, key_style: str):
    category_order = ordered(categories, order)
    category_codes = {label if key_style == "semantic" else f"c{index:03d}": label
                      for index, label in enumerate(category_order)}
    kind_order = ordered(list(CLASSIFICATIONS), order)
    kind_codes = {label if key_style == "semantic" else f"k{index:02d}": label
                  for index, label in enumerate(kind_order)}
    return {
        "classification": {
            "type": "choice",
            "instructions": "Choose the economic type of this personal-finance transaction. Escolha o tipo econômico correto.",
            "criteria": {code: CLASSIFICATIONS[label] for code, label in kind_codes.items()},
        },
        "category": {
            "type": "choice",
            "instructions": "Choose the single correct personal-finance category. Escolha exatamente uma categoria financeira.",
            "criteria": {code: f"Personal-finance category: {label}. Categoria financeira: {label}." for code, label in category_codes.items()},
        },
    }, kind_codes, category_codes


def expected_calibration_error(rows: list[dict], field: str, bins: int = 10):
    total = len(rows)
    if not total:
        return None
    error = 0.0
    for index in range(bins):
        lower, upper = index / bins, (index + 1) / bins
        selected = [row for row in rows if lower <= row[f"{field}_confidence"] <= upper
                    and (index == bins - 1 or row[f"{field}_confidence"] < upper)]
        if selected:
            accuracy = sum(row[f"{field}_correct"] for row in selected) / len(selected)
            confidence = sum(row[f"{field}_confidence"] for row in selected) / len(selected)
            error += len(selected) / total * abs(accuracy - confidence)
    return round(error, 4)


def gate(rows: list[dict], field: str, selected: list[dict]):
    grouped: dict[str, bool] = {}
    for row in selected:
        grouped[row["group"]] = grouped.get(row["group"], True) and row[f"{field}_correct"]
    correct_groups = sum(grouped.values())
    accepted_amount = sum(row["amount"] for row in selected)
    wrong_amount = sum(row["amount"] for row in selected if not row[f"{field}_correct"])
    return {
        "accepted": len(selected),
        "groups": len(grouped),
        "coverage": ratio(len(selected), len(rows)),
        "precision": ratio(sum(row[f"{field}_correct"] for row in selected), len(selected)),
        "groupPrecision": ratio(correct_groups, len(grouped)),
        "groupPrecisionLowerBound95": wilson_lower_bound(correct_groups, len(grouped)),
        "wrongAmountShare": ratio(wrong_amount, accepted_amount),
    }


def summarize(rows: list[dict], field: str):
    grouped: dict[str, bool] = {}
    for row in rows:
        grouped[row["group"]] = grouped.get(row["group"], True) and row[f"{field}_correct"]
    gates = []
    for threshold in (0, .25, .5, .6, .7, .8, .9, .95, .98, .99):
        selected = [row for row in rows if row[f"{field}_confidence"] >= threshold]
        gates.append({"threshold": threshold, **gate(rows, field, selected)})
    return {
        "predictions": len(rows),
        "accuracy": ratio(sum(row[f"{field}_correct"] for row in rows), len(rows)),
        "groupAccuracy": ratio(sum(grouped.values()), len(grouped)),
        "meanAnswerConfidence": ratio(sum(row[f"{field}_confidence"] for row in rows), len(rows)),
        "expectedCalibrationError10Bins": expected_calibration_error(rows, field),
        "confidenceGates": gates,
    }


def run_variant(agent, examples: list[dict], categories: list[str], order: str, include_source: bool,
                batch_size: int, key_style: str):
    prompt, kind_codes, category_codes = questions(categories, order, key_style)
    start = time.perf_counter()
    results = agent.predict_batch([state(row, include_source) for row in examples], prompt, batch_size=batch_size,
                                  lang="pt", sort_by_length=True)
    elapsed = time.perf_counter() - start
    observations = []
    for row, result in zip(examples, results):
        kind = result["answers"]["classification"]
        category = result["answers"]["category"]
        kind_label = kind_codes.get(kind.get("choice"))
        category_label = category_codes.get(category.get("choice"))
        observations.append({
            "id": row["id"],
            "group": row["merchantGroup"],
            "amount": abs(float(row["features"]["amount"])),
            "classification_label": kind_label,
            "classification_correct": kind_label == row["decision"]["classification"],
            "classification_confidence": float(kind.get("answer_confidence") or 0),
            "category_label": category_label,
            "category_correct": category_label == row["decision"]["category"],
            "category_confidence": float(category.get("answer_confidence") or 0),
            "source_category": None if row["features"]["hasOverride"] else row["features"]["category"],
        })
    source_agreement = [row for row in observations if row["source_category"] is not None
                        and row["category_label"] == row["source_category"]]
    return observations, {
        "order": order,
        "keyStyle": key_style,
        "sourceCategoryInState": include_source,
        "elapsedSeconds": round(elapsed, 3),
        "rowsPerSecond": ratio(len(observations), elapsed),
        "classification": summarize(observations, "classification"),
        "category": summarize(observations, "category"),
        "categorySourceAgreement": gate(observations, "category", source_agreement),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    parser.add_argument("--model", default="convaiinnovations/laya-multilingual")
    parser.add_argument("--device", default="cuda", choices=("cuda", "cpu", "mps", "xpu"))
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--key-style", default="semantic", choices=("semantic", "opaque"))
    parser.add_argument("--allow-download", action="store_true", help="Permit fetching the model checkpoint from the network; offline by default")
    args = parser.parse_args()
    if not args.allow_download:
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    if not 1 <= args.batch_size <= 128:
        parser.error("batch-size must be from 1 to 128")
    try:
        with open(args.file, encoding="utf-8") as handle:
            payload = json.load(handle)
        examples = payload["examples"]
        if not isinstance(examples, list) or len(examples) < 10:
            raise ValueError
        examples = [row for row in examples if {"classification", "category"}.issubset(row["provenance"]["approvedFields"])]
        categories = sorted({row["decision"]["category"] for row in examples})
        if len(examples) < 10 or len(categories) < 2:
            raise ValueError
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
        print("Unable to read a valid reviewed dataset.", file=sys.stderr)
        return 2

    try:
        import laya
    except ImportError:
        print("Laya is not installed in this Python environment.", file=sys.stderr)
        return 2

    load_start = time.perf_counter()
    agent = laya.load(args.model, device=args.device)
    load_seconds = time.perf_counter() - load_start
    alphabetical, alphabetical_report = run_variant(agent, examples, categories, "alphabetical", False, args.batch_size, args.key_style)
    shuffled, shuffled_report = run_variant(agent, examples, categories, "hashed", False, args.batch_size, args.key_style)
    source_aware, source_report = run_variant(agent, examples, categories, "alphabetical", True, args.batch_size, args.key_style)
    by_id = {row["id"]: row for row in shuffled}
    stable_category = sum(row["category_label"] == by_id[row["id"]]["category_label"] for row in alphabetical)
    stable_kind = sum(row["classification_label"] == by_id[row["id"]]["classification_label"] for row in alphabetical)
    print(json.dumps({
        "version": 1,
        "algorithm": "laya_typed_choice_zero_shot",
        "libraryVersion": getattr(laya, "__version__", "unknown"),
        "model": args.model,
        "device": args.device,
        "examples": len(examples),
        "independentMerchantGroups": len({row["merchantGroup"] for row in examples}),
        "categoryOptions": len(categories),
        "keyStyle": args.key_style,
        "loadSeconds": round(load_seconds, 3),
        "variants": {
            "noSourceAlphabetical": alphabetical_report,
            "noSourceHashedOrder": shuffled_report,
            "sourceAwareAlphabetical": source_report,
        },
        "optionOrderStability": {
            "classification": ratio(stable_kind, len(alphabetical)),
            "category": ratio(stable_category, len(alphabetical)),
        },
        "productionThresholdValidated": False,
        "aggregateOnly": True,
        "limitations": [
            "Zero-shot grouped metrics are exploratory and are not forward temporal calibration.",
            "The checkpoint has no Saldo-specific probability calibration.",
            "The personal taxonomy has more options than Laya recommends for one choice question.",
        ],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

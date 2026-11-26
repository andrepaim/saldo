#!/usr/bin/env python3
"""Aggregate-only local benchmark for reviewed Saldo labels.

The explicit input file stays local. No descriptions, labels, identifiers, or
per-row predictions are printed or written.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from math import sqrt
from pathlib import Path

from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.naive_bayes import ComplementNB
from sklearn.pipeline import FeatureUnion
from sklearn.svm import LinearSVC


def ratio(numerator: float, denominator: float):
    return round(numerator / denominator, 4) if denominator else None


def wilson_lower_bound(successes: int, total: int, z: float = 1.959963984540054):
    if not total:
        return None
    proportion = successes / total
    denominator = 1 + z * z / total
    center = proportion + z * z / (2 * total)
    adjustment = z * sqrt((proportion * (1 - proportion) + z * z / (4 * total)) / total)
    return round(max(0, (center - adjustment) / denominator), 4)


def text(example: dict) -> str:
    features = example["features"]
    amount = abs(float(features["amount"]))
    bucket = "u10" if amount < 10 else "u50" if amount < 50 else "u200" if amount < 200 else "u1000" if amount < 1000 else "u5000" if amount < 5000 else "o5000"
    source = "" if features["hasOverride"] else f' source_{features["category"]}'
    return (f'{features["description"]} account_{features["accountType"]} direction_{features["transactionType"]} '
            f'rail_{features.get("rail") or "unknown"} amount_{bucket}{source}')


def partitions(examples: list[dict], count: int = 5):
    groups: dict[str, list[dict]] = {}
    for row in examples:
        groups.setdefault(row["merchantGroup"], []).append(row)
    bins = [[] for _ in range(count)]
    for _, rows in sorted(groups.items(), key=lambda item: hashlib.sha256(item[0].encode()).hexdigest()):
        target = min(range(count), key=lambda index: (len(bins[index]), index))
        bins[target].extend(rows)
    return bins


def vectorizer(kind: str):
    if kind == "word":
        return TfidfVectorizer(lowercase=True, strip_accents="unicode", ngram_range=(1, 2), sublinear_tf=True, min_df=1)
    if kind == "char":
        return TfidfVectorizer(lowercase=True, strip_accents="unicode", analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True, min_df=1)
    return FeatureUnion([
        ("word", TfidfVectorizer(lowercase=True, strip_accents="unicode", ngram_range=(1, 2), sublinear_tf=True, min_df=1)),
        ("char", TfidfVectorizer(lowercase=True, strip_accents="unicode", analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True, min_df=1)),
    ])


def classifier(algorithm: str, value: float):
    if algorithm == "logistic_regression":
        return LogisticRegression(C=value, max_iter=2000, class_weight="balanced", random_state=0)
    if algorithm == "linear_svc":
        return LinearSVC(C=value, class_weight="balanced", random_state=0)
    return ComplementNB(alpha=value)


def evaluate(examples: list[dict], field: str, kind: str, algorithm: str, value: float):
    observations = []
    bins = partitions(examples)
    for index, test in enumerate(bins):
        training = [row for position, fold in enumerate(bins) if position != index for row in fold]
        training = [row for row in training if field in row["provenance"]["approvedFields"]]
        test = [row for row in test if field in row["provenance"]["approvedFields"]]
        transform = vectorizer(kind)
        train_vectors = transform.fit_transform([text(row) for row in training])
        model = classifier(algorithm, value)
        model.fit(train_vectors, [row["decision"][field] for row in training])
        test_vectors = transform.transform([text(row) for row in test])
        scores_by_row = model.predict_proba(test_vectors) if hasattr(model, "predict_proba") else model.decision_function(test_vectors)
        for row, scores in zip(test, scores_by_row):
            best = int(scores.argmax())
            ordered = sorted(scores, reverse=True)
            observations.append({"group": row["merchantGroup"], "correct": model.classes_[best] == row["decision"][field],
                                 "score": float(scores[best]), "margin": float(ordered[0] - ordered[1]),
                                 "amount": abs(float(row["features"]["amount"]))})
    candidates = []
    thresholds = (.5, .6, .7, .8, .9, .95) if algorithm != "linear_svc" else (0, .25, .5, .75, 1.0, 1.5)
    for threshold in thresholds:
        accepted = [row for row in observations if row["score"] >= threshold and row["margin"] >= .1]
        groups: dict[str, bool] = {}
        for row in accepted:
            groups[row["group"]] = groups.get(row["group"], True) and row["correct"]
        correct_groups = sum(groups.values())
        candidates.append({"threshold": threshold, "accepted": len(accepted), "groups": len(groups),
                           "coverage": ratio(len(accepted), len(observations)),
                           "precision": ratio(sum(row["correct"] for row in accepted), len(accepted)),
                           "groupPrecision": ratio(correct_groups, len(groups)),
                           "groupPrecisionLowerBound95": wilson_lower_bound(correct_groups, len(groups)),
                           "wrongAmountShare": ratio(sum(row["amount"] for row in accepted if not row["correct"]),
                                                     sum(row["amount"] for row in accepted))})
    gates = sorted((row for row in candidates if row["groups"] >= 20 and (row["groupPrecisionLowerBound95"] or 0) >= .95
                    and (row["wrongAmountShare"] or 0) <= .01),
                   key=lambda row: (-(row["coverage"] or 0), -(row["groupPrecision"] or 0)))
    return {"predictions": len(observations), "accuracy": ratio(sum(row["correct"] for row in observations), len(observations)),
            "exploratoryGate": gates[0] if gates else None}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    args = parser.parse_args()
    payload = json.loads(Path(args.file).read_text())
    examples = payload["examples"]
    candidates = []
    grids = {"logistic_regression": (.5, 1.0, 2.0, 4.0), "linear_svc": (.25, .5, 1.0, 2.0), "complement_naive_bayes": (.25, .5, 1.0, 2.0)}
    for algorithm, values in grids.items():
        for kind in ("word", "char", "combined"):
            for value in values:
                candidates.append({"algorithm": algorithm, "features": kind, "parameter": value,
                                   "classification": evaluate(examples, "classification", kind, algorithm, value),
                                   "category": evaluate(examples, "category", kind, algorithm, value)})
    candidates.sort(key=lambda row: (-row["category"]["accuracy"], -row["classification"]["accuracy"], row["algorithm"], row["features"], row["parameter"]))
    best_by_algorithm = {algorithm: next(row for row in candidates if row["algorithm"] == algorithm) for algorithm in grids}
    print(json.dumps({"version": 2, "strategy": "five_fold_merchant_grouped_cross_validation", "algorithm": "tfidf_open_source_classifiers",
                      "examples": len(examples), "candidateCount": len(candidates), "best": candidates[0], "candidates": candidates,
                      "bestByAlgorithm": best_by_algorithm,
                      "productionThresholdValidated": False,
                      "limitation": "Exploratory grouped cross-validation is not forward temporal calibration."}, indent=2))


if __name__ == "__main__":
    main()

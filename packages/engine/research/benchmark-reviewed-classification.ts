import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exactMerchantKey, predictLocalClassifier, trainLocalClassifier, validateExamples, type HeadPrediction, type ValidatedExample } from "../src/classification-model.js";
import { wilsonLowerBound } from "../src/classification-calibration.js";

type Field = "classification" | "category";
type Observation = { field: Field; group: string; correct: boolean; amount: number; targetKnown: boolean; prediction: HeadPrediction };
const fields: Field[] = ["classification", "category"];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ratio = (n: number, d: number) => d ? Math.round(n / d * 10_000) / 10_000 : null;

function readExamples(file: string) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!raw || raw.version !== 1 || !Array.isArray(raw.examples)) throw new Error("Expected a version 1 reviewed-example dataset.");
  return validateExamples(raw.examples);
}

function folds(examples: ValidatedExample[], count: number) {
  const groups = new Map<string, ValidatedExample[]>();
  for (const example of examples) groups.set(example.merchantGroup, [...(groups.get(example.merchantGroup) ?? []), example]);
  const bins = Array.from({ length: count }, () => [] as ValidatedExample[]);
  for (const [, rows] of [...groups].sort(([left], [right]) => hash(left).localeCompare(hash(right)))) {
    const target = bins.map((bin, index) => ({ index, size: bin.length })).sort((a, b) => a.size - b.size || a.index - b.index)[0].index;
    bins[target].push(...rows);
  }
  return bins;
}

function gateMetrics(rows: Observation[], threshold: number, margin: number, known: number) {
  const accepted = rows.filter(({ prediction }) => prediction.label !== null && prediction.rawScore !== null && prediction.rawScore >= threshold
    && prediction.margin !== null && prediction.margin >= margin && prediction.knownFeatureFraction >= known);
  const byGroup = new Map<string, boolean>();
  for (const row of accepted) byGroup.set(row.group, (byGroup.get(row.group) ?? true) && row.correct);
  const correct = accepted.filter((row) => row.correct).length, correctGroups = [...byGroup.values()].filter(Boolean).length;
  const acceptedAmount = accepted.reduce((sum, row) => sum + row.amount, 0);
  const wrongAmount = accepted.filter((row) => !row.correct).reduce((sum, row) => sum + row.amount, 0);
  return { threshold, minMargin: margin, minKnownFeatureFraction: known, accepted: accepted.length, groups: byGroup.size,
    coverage: ratio(accepted.length, rows.length), precision: ratio(correct, accepted.length), groupPrecision: ratio(correctGroups, byGroup.size),
    groupPrecisionLowerBound95: wilsonLowerBound(correctGroups, byGroup.size), amountCoverage: ratio(acceptedAmount, rows.reduce((sum, row) => sum + row.amount, 0)),
    wrongAmountShare: ratio(wrongAmount, acceptedAmount) };
}

export function benchmarkReviewedExamples(examples: ValidatedExample[], foldCount = 5) {
  if (examples.length < 10) throw new Error("At least ten reviewed examples are required.");
  const partitions = folds(examples, Math.min(foldCount, new Set(examples.map((row) => row.merchantGroup)).size));
  const observations: Observation[] = [];
  for (let index = 0; index < partitions.length; index++) {
    const test = partitions[index], training = partitions.flatMap((rows, position) => position === index ? [] : rows);
    const model = trainLocalClassifier(training, { trainedAt: "2099-01-01T00:00:00Z" });
    for (const example of test) {
      const prediction = predictLocalClassifier(model, example.features);
      for (const field of fields) if (example.provenance.approvedFields.includes(field)) observations.push({ field, group: example.merchantGroup,
        correct: prediction[field].label === example.decision[field], amount: Math.abs(example.features.amount), prediction: prediction[field],
        targetKnown: training.some((row) => row.provenance.approvedFields.includes(field) && row.decision[field] === example.decision[field]) });
    }
  }
  const repeatObservations: Observation[] = [];
  const grouped = new Map<string, ValidatedExample[]>();
  for (const example of examples) grouped.set(example.merchantGroup, [...(grouped.get(example.merchantGroup) ?? []), example]);
  for (const [group, groupRows] of grouped) {
    if (groupRows.length < 2) continue;
    const ordered = groupRows.slice().sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt) || left.id.localeCompare(right.id));
    const test = ordered.at(-1)!, training = examples.filter((row) => row.id !== test.id);
    const model = trainLocalClassifier(training, { trainedAt: "2099-01-01T00:00:00Z" });
    const prediction = predictLocalClassifier(model, test.features);
    for (const field of fields) if (test.provenance.approvedFields.includes(field)) repeatObservations.push({ field, group,
      correct: prediction[field].label === test.decision[field], amount: Math.abs(test.features.amount), prediction: prediction[field],
      targetKnown: training.some((row) => row.provenance.approvedFields.includes(field) && row.decision[field] === test.decision[field]) });
  }
  const summarize = (rows: Observation[], minimumGroups: number) => {
    const predicted = rows.filter((row) => row.prediction.label !== null), correct = predicted.filter((row) => row.correct);
    const known = rows.filter((row) => row.targetKnown), predictedKnown = predicted.filter((row) => row.targetKnown);
    const candidates = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.98, 0.99].flatMap((threshold) =>
      [0, 0.05, 0.1, 0.2, 0.3].flatMap((margin) => [0.08, 0.15, 0.25, 0.4, 0.5].map((fraction) => gateMetrics(rows, threshold, margin, fraction))));
    const supported = candidates.filter((candidate) => candidate.groups >= minimumGroups && (candidate.groupPrecision ?? 0) >= .95)
      .sort((a, b) => (b.coverage ?? 0) - (a.coverage ?? 0) || (b.groupPrecision ?? 0) - (a.groupPrecision ?? 0));
    const byEvidence = Object.fromEntries(["exact_merchant", "source_category", "normalized_class_score"].map((kind) => {
      const selected = predicted.filter((row) => row.prediction.scoreKind === kind);
      return [kind, { predictions: selected.length, precision: ratio(selected.filter((row) => row.correct).length, selected.length),
        coverage: ratio(selected.length, rows.length) }];
    }));
    return { labeled: rows.length, independentGroups: new Set(rows.map((row) => row.group)).size, knownTargetLabelCoverage: ratio(known.length, rows.length),
      predicted: predicted.length, predictionCoverage: ratio(predicted.length, rows.length), accuracyOnPredicted: ratio(correct.length, predicted.length),
      accuracyOnPredictedKnownLabels: ratio(predictedKnown.filter((row) => row.correct).length, predictedKnown.length),
      endToEndAccuracy: ratio(correct.length, rows.length), evidenceRoutes: byEvidence, exploratoryGate: supported[0] ?? null };
  };
  const report = Object.fromEntries(fields.map((field) => {
    const rows = observations.filter((row) => row.field === field);
    return [field, { newMerchant: summarize(rows, 20), repeatMerchant: summarize(repeatObservations.filter((row) => row.field === field), 10),
      productionThresholdValidated: false,
      limitation: "Grouped cross-validation and leave-latest recurrence tests are exploratory; neither is the future temporal calibration required for unattended changes." }];
  }));
  const categoryCounts = new Map<string, number>();
  for (const row of examples.filter((item) => item.provenance.approvedFields.includes("category"))) {
    categoryCounts.set(row.decision.category, (categoryCounts.get(row.decision.category) ?? 0) + 1);
  }
  const conflicting = (key: (row: ValidatedExample) => string) => {
    const groups = new Map<string, Set<string>>();
    for (const row of examples) groups.set(key(row), (groups.get(key(row)) ?? new Set<string>()).add(row.decision.category));
    return [...groups.values()].filter((labels) => labels.size > 1).length;
  };
  return { version: 1, state: "exploratory_completed", algorithm: "hybrid-exact-naive-bayes", validation: {
    strategy: "deterministic_grouped_cross_validation", folds: partitions.length, examples: examples.length,
    independentMerchantGroups: new Set(examples.map((row) => row.merchantGroup)).size,
    distinctCategoryLabels: new Set(examples.filter((row) => row.provenance.approvedFields.includes("category")).map((row) => row.decision.category)).size,
    categorySupport: { singletonLabels: [...categoryCounts.values()].filter((count) => count === 1).length,
      labelsWithAtMostTwoExamples: [...categoryCounts.values()].filter((count) => count <= 2).length,
      examplesInSingletonLabels: [...categoryCounts.values()].filter((count) => count === 1).reduce((sum, count) => sum + count, 0) },
    categoryConflictGroups: { broadMerchant: conflicting((row) => row.merchantGroup), exactMerchantAccount: conflicting((row) => exactMerchantKey(row.features)) },
    noMerchantGroupLeakage: true, aggregateOnly: true }, fields: report,
    decision: "Exploratory gates are diagnostic only. Production calibration still requires future reviewed labels after this training cohort." };
}

async function main(args: string[]) {
  if (args.length !== 2 || args[0] !== "--file") throw new Error("Usage: tsx research/benchmark-reviewed-classification.ts --file reviewed-examples.json");
  const report = benchmarkReviewedExamples(readExamples(path.resolve(args[1])));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Benchmark failed"}\n`); process.exitCode = 1;
});

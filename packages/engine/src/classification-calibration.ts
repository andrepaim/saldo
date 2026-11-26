import { createHash } from "node:crypto";
import { z } from "zod";
import {
  predictLocalClassifier, validateExamples, validateLocalClassifierModel,
  type HeadPrediction, type LocalClassifierModel, type ValidatedExample,
} from "./classification-model.js";

const fields = ["classification", "category"] as const;
type Field = typeof fields[number];
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, ordered(entry)]));
  return value;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(ordered(value))).digest("hex");
const groupKey = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
const groupHash = (value: string) => hash(groupKey(value));
const ratio = (n: number, d: number) => d ? n / d : null;

function timestamp(value: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.test(value)) throw new Error("A valid ISO temporal boundary is required.");
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) throw new Error("A valid calendar date is required.");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("A valid temporal boundary is required.");
  return time;
}

function checkedExamples(raw: ValidatedExample[]) {
  return raw.length ? validateExamples(raw) : [];
}

/** Entire merchant groups move together. A group touching both sides of a
 * boundary or labeled after its fitting cutoff is quarantined; even its earlier
 * examples cannot train the model with knowledge unavailable at that time. */
export function groupedTemporalSplit(raw: ValidatedExample[], options: { trainUntil?: string; calibrationUntil?: string } = {}) {
  const examples = checkedExamples(raw);
  const times = [...new Set(examples.map((example) => timestamp(example.occurredAt)))].sort((a, b) => a - b);
  if ((options.trainUntil === undefined) !== (options.calibrationUntil === undefined)) {
    throw new Error("Supply both trainUntil and calibrationUntil, or neither.");
  }
  let trainEnd: number | null = null, calibrationEnd: number | null = null;
  if (options.trainUntil && options.calibrationUntil) {
    trainEnd = timestamp(options.trainUntil); calibrationEnd = timestamp(options.calibrationUntil);
    if (trainEnd >= calibrationEnd) throw new Error("Training must end before calibration ends.");
  } else if (times.length >= 3) {
    const trainIndex = Math.max(0, Math.min(times.length - 3, Math.floor(times.length * .6) - 1));
    const calibrationIndex = Math.max(trainIndex + 1, Math.min(times.length - 2, Math.floor(times.length * .8) - 1));
    trainEnd = times[trainIndex]; calibrationEnd = times[calibrationIndex];
  }
  const train: ValidatedExample[] = [], calibration: ValidatedExample[] = [], test: ValidatedExample[] = [], excluded: ValidatedExample[] = [];
  const groups = new Map<string, ValidatedExample[]>();
  for (const example of examples) {
    const key = groupKey(example.merchantGroup);
    groups.set(key, [...(groups.get(key) ?? []), example]);
  }
  for (const rows of groups.values()) {
    if (trainEnd === null || calibrationEnd === null) { excluded.push(...rows); continue; }
    const first = Math.min(...rows.map((row) => timestamp(row.occurredAt)));
    const last = Math.max(...rows.map((row) => timestamp(row.occurredAt)));
    const lastReviewed = Math.max(...rows.map((row) => timestamp(row.provenance.reviewedAt)));
    if (last <= trainEnd && lastReviewed <= trainEnd) train.push(...rows);
    else if (first > trainEnd && last <= calibrationEnd && lastReviewed <= calibrationEnd) calibration.push(...rows);
    else if (first > calibrationEnd) test.push(...rows);
    else excluded.push(...rows);
  }
  for (const rows of [train, calibration, test, excluded]) rows.sort((a, b) => timestamp(a.occurredAt) - timestamp(b.occurredAt) || a.id.localeCompare(b.id));
  const countGroups = (rows: ValidatedExample[]) => new Set(rows.map((row) => groupKey(row.merchantGroup))).size;
  const ready = train.length > 0 && calibration.length > 0 && test.length > 0;
  return { train, calibration, test, excluded, report: {
    state: ready ? "ready" as const : "insufficient_data" as const,
    strategy: "forward_only_grouped_temporal" as const,
    boundaries: { trainUntil: trainEnd === null ? null : new Date(trainEnd).toISOString(),
      calibrationUntil: calibrationEnd === null ? null : new Date(calibrationEnd).toISOString() },
    examples: { train: train.length, calibration: calibration.length, test: test.length, excluded: excluded.length },
    merchantGroups: { train: countGroups(train), calibration: countGroups(calibration), test: countGroups(test), excluded: countGroups(excluded) },
    warnings: [
      ...(!ready ? ["Insufficient distinct time/group support for all three independent partitions. No random split was substituted."] : []),
      ...(excluded.length ? ["Whole groups spanning a boundary or annotated after their fitting cutoff were quarantined. Their earlier rows were not used for training."] : []),
    ],
  } };
}

// Acklam's inverse-normal approximation, sufficient for approximate Wilson
// bounds. This is a one-sided bound, adjusted for threshold/head selection.
function inverseNormal(p: number) {
  if (!(p > 0 && p < 1)) throw new Error("Confidence must be strictly between zero and one.");
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-.007784894002430293, -.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [.007784695709041462, .3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p < .02425 || p > .97575) {
    const q = Math.sqrt(-2 * Math.log(p < .02425 ? p : 1 - p));
    const value = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    return p < .02425 ? value : -value;
  }
  const q = p - .5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
    / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export function wilsonLowerBound(correct: number, count: number, confidence = .95) {
  if (!Number.isInteger(correct) || !Number.isInteger(count) || count < 0 || correct < 0 || correct > count) throw new Error("Invalid independent-group counts.");
  if (!(confidence > .5 && confidence < 1)) throw new Error("One-sided confidence must exceed one half and be below one.");
  if (!count) return null;
  const z = inverseNormal(confidence), p = correct / count, z2 = z * z;
  return Math.max(0, (p + z2 / (2 * count) - z * Math.sqrt(p * (1 - p) / count + z2 / (4 * count * count))) / (1 + z2 / count));
}

const optionsSchema = z.object({
  minSamples: z.number().int().min(2).max(100000).default(30),
  minGroups: z.number().int().min(2).max(100000).default(30),
  targetPrecision: z.number().min(.5).max(.9999).default(.95),
  confidence: z.number().min(.8).max(.9999).default(.95),
  thresholds: z.array(z.number().min(.5).max(1)).min(1).max(20).default([.5, .7, .8, .9, .95, .98, .99]),
}).strict();
const eligibilitySchema = z.object({
  minMargin: z.number().min(0).max(1).default(.1),
  minKnownFeatureFraction: z.number().min(0).max(1).default(.5),
}).strict();
export type CalibrationOptions = Partial<z.infer<typeof optionsSchema>> & Partial<z.infer<typeof eligibilitySchema>>;
const fieldSchema = z.object({
  state: z.enum(["calibrated", "uncalibrated"]), threshold: z.number().min(.5).max(1).nullable(),
  sampleCount: z.number().int().nonnegative(), groupCount: z.number().int().nonnegative(),
  correctExamples: z.number().int().nonnegative(), correctGroups: z.number().int().nonnegative(),
  precision: z.number().min(0).max(1).nullable(), lowerBound: z.number().min(0).max(1).nullable(),
  reasons: z.array(z.string().max(200)).max(10),
}).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const artifactSchema = z.object({
  version: z.literal(1), modelVersion: z.string().min(1), trainingFingerprint: digest,
  state: z.enum(["calibrated", "uncalibrated"]), dataKind: z.enum(["synthetic", "reviewed"]), productionReady: z.boolean(),
  eligibility: eligibilitySchema, options: optionsSchema,
  fields: z.object({ classification: fieldSchema, category: fieldSchema }).strict(),
  calibration: z.object({
    exampleCount: z.number().int().nonnegative(), exampleHashes: z.array(digest), groupHashes: z.array(digest),
    earliestOccurredAt: z.string().nullable(), latestOccurredAt: z.string().nullable(), latestReviewedAt: z.string().nullable(), sourceFingerprint: digest,
  }).strict(),
  artifactFingerprint: digest,
}).strict();
export type CalibrationArtifact = z.infer<typeof artifactSchema>;

function assertHeldOut(model: LocalClassifierModel, examples: ValidatedExample[], calibration?: CalibrationArtifact) {
  const trainingIds = new Set(model.training.exampleIds);
  const trainingGroups = new Set(model.training.merchantGroups.map(groupKey));
  const calibrationIds = new Set(calibration?.calibration.exampleHashes ?? []);
  const calibrationGroups = new Set(calibration?.calibration.groupHashes ?? []);
  const boundary = Math.max(timestamp(model.training.latestOccurredAt), timestamp(model.training.latestReviewedAt),
    ...(calibration?.calibration.latestOccurredAt ? [timestamp(calibration.calibration.latestOccurredAt)] : []),
    ...(calibration?.calibration.latestReviewedAt ? [timestamp(calibration.calibration.latestReviewedAt)] : []));
  for (const example of examples) {
    if (trainingIds.has(example.id) || trainingGroups.has(groupKey(example.merchantGroup))) throw new Error("Held-out examples overlap a training ID or merchant group.");
    if (calibrationIds.has(hash(example.id)) || calibrationGroups.has(groupHash(example.merchantGroup))) throw new Error("Test examples overlap calibration IDs or merchant groups.");
    if (timestamp(example.occurredAt) <= boundary) throw new Error("Held-out examples must occur strictly after the preceding partition and its annotation availability.");
  }
}

function modelHasSynthetic(model: LocalClassifierModel) {
  return Number((model.training as typeof model.training & { syntheticExampleCount?: number }).syntheticExampleCount ?? 0) > 0;
}

export function isEligiblePrediction(head: HeadPrediction, eligibility: CalibrationArtifact["eligibility"]) {
  return head.label !== null && head.rawScore !== null && head.margin !== null
    && head.margin >= eligibility.minMargin && head.knownFeatureFraction >= eligibility.minKnownFeatureFraction;
}

/** Calibration selects only among a declared threshold grid. Wilson confidence
 * is Bonferroni-adjusted for that grid and both heads. A merchant group counts
 * correct only when ALL of its accepted predictions are correct. */
export function calibrateClassifier(rawModel: LocalClassifierModel, raw: ValidatedExample[], requested: CalibrationOptions = {}): CalibrationArtifact {
  const model = validateLocalClassifierModel(rawModel), examples = checkedExamples(raw);
  assertHeldOut(model, examples);
  const { minMargin, minKnownFeatureFraction, ...rawOptions } = requested;
  const options = optionsSchema.parse(rawOptions);
  options.thresholds = [...new Set(options.thresholds)].sort((a, b) => a - b);
  const eligibility = eligibilitySchema.parse({ ...(minMargin === undefined ? {} : { minMargin }), ...(minKnownFeatureFraction === undefined ? {} : { minKnownFeatureFraction }) });
  const adjustedConfidence = 1 - (1 - options.confidence) / (options.thresholds.length * fields.length);
  const synthetic = modelHasSynthetic(model) || examples.some((example) => example.synthetic === true);
  const predictions = examples.map((example) => ({ example, prediction: predictLocalClassifier(model, example.features) }));
  const perField = {} as CalibrationArtifact["fields"];
  for (const field of fields) {
    const labeled = predictions.filter(({ example }) => example.provenance.approvedFields.includes(field));
    const candidates = options.thresholds.map((threshold) => {
      const accepted = labeled.filter(({ prediction }) => isEligiblePrediction(prediction[field], eligibility) && prediction[field].rawScore! >= threshold);
      const byGroup = new Map<string, boolean>();
      let correctExamples = 0;
      for (const { example, prediction } of accepted) {
        const correct = prediction[field].label === example.decision[field];
        if (correct) correctExamples++;
        const group = groupKey(example.merchantGroup);
        byGroup.set(group, (byGroup.get(group) ?? true) && correct);
      }
      const correctGroups = [...byGroup.values()].filter(Boolean).length;
      return { threshold, sampleCount: accepted.length, groupCount: byGroup.size, correctExamples, correctGroups,
        precision: ratio(correctGroups, byGroup.size), lowerBound: wilsonLowerBound(correctGroups, byGroup.size, adjustedConfidence) };
    });
    const selected = candidates.find((candidate) => candidate.sampleCount >= options.minSamples && candidate.groupCount >= options.minGroups
      && candidate.lowerBound !== null && candidate.lowerBound >= options.targetPrecision);
    const metrics = selected ?? candidates[0];
    const calibrated = Boolean(selected) && !synthetic;
    perField[field] = { ...metrics, state: calibrated ? "calibrated" : "uncalibrated", threshold: calibrated ? selected!.threshold : null,
      reasons: [
        ...(synthetic ? ["synthetic_data_not_production_calibration"] : []),
        ...(!metrics.sampleCount ? ["no_supported_predictions"] : []),
        ...(metrics.sampleCount < options.minSamples ? ["insufficient_sample_support"] : []),
        ...(metrics.groupCount < options.minGroups ? ["insufficient_independent_merchant_groups"] : []),
        ...(!selected && metrics.sampleCount && metrics.groupCount >= options.minGroups && metrics.sampleCount >= options.minSamples
          ? ["precision_lower_bound_below_target"] : []),
      ],
    };
  }
  const both = fields.every((field) => perField[field].state === "calibrated");
  const sortedTimes = examples.map((example) => timestamp(example.occurredAt)).sort((a, b) => a - b);
  const latestReview = examples.length ? Math.max(...examples.map((example) => timestamp(example.provenance.reviewedAt))) : null;
  const payload: Omit<CalibrationArtifact, "artifactFingerprint"> = {
    version: 1, modelVersion: model.version, trainingFingerprint: hash(model.training),
    state: both ? "calibrated" : "uncalibrated", dataKind: synthetic ? "synthetic" : "reviewed", productionReady: both && !synthetic,
    eligibility, options, fields: perField,
    calibration: { exampleCount: examples.length, exampleHashes: examples.map((example) => hash(example.id)).sort(),
      groupHashes: [...new Set(examples.map((example) => groupHash(example.merchantGroup)))].sort(),
      earliestOccurredAt: sortedTimes.length ? new Date(sortedTimes[0]).toISOString() : null,
      latestOccurredAt: sortedTimes.length ? new Date(sortedTimes.at(-1)!).toISOString() : null,
      latestReviewedAt: latestReview === null ? null : new Date(latestReview).toISOString(),
      sourceFingerprint: hash([...examples].sort((a, b) => a.id.localeCompare(b.id))),
    },
  };
  return { ...payload, artifactFingerprint: hash(payload) };
}

/** Shape/hash checks detect corruption, not dishonest provenance. Pass the full
 * model to additionally verify training metadata, group leakage and chronology. */
export function validateCalibrationArtifact(raw: unknown, expectedModel: string | LocalClassifierModel): CalibrationArtifact {
  const artifact = artifactSchema.parse(raw);
  const version = typeof expectedModel === "string" ? expectedModel : expectedModel.version;
  if (artifact.modelVersion !== version) throw new Error("Calibration belongs to a different model version.");
  const { artifactFingerprint, ...payload } = artifact;
  if (hash(payload) !== artifactFingerprint) throw new Error("Calibration artifact fingerprint does not match its contents.");
  const meta = artifact.calibration;
  if (meta.exampleHashes.length !== meta.exampleCount || new Set(meta.exampleHashes).size !== meta.exampleCount
    || new Set(meta.groupHashes).size !== meta.groupHashes.length || meta.groupHashes.length > meta.exampleCount) throw new Error("Calibration support metadata is inconsistent.");
  if (meta.exampleCount ? !meta.earliestOccurredAt || !meta.latestOccurredAt || !meta.latestReviewedAt
    || timestamp(meta.earliestOccurredAt) > timestamp(meta.latestOccurredAt) || timestamp(meta.latestOccurredAt) > timestamp(meta.latestReviewedAt)
    : meta.earliestOccurredAt !== null || meta.latestOccurredAt !== null || meta.latestReviewedAt !== null || meta.groupHashes.length !== 0) throw new Error("Calibration dates or annotation availability are inconsistent.");
  const thresholds = artifact.options.thresholds;
  if (new Set(thresholds).size !== thresholds.length || thresholds.some((value, i) => i > 0 && thresholds[i - 1] >= value)) throw new Error("Calibration thresholds must be unique and sorted.");
  const adjusted = 1 - (1 - artifact.options.confidence) / (thresholds.length * fields.length);
  for (const field of fields) {
    const result = artifact.fields[field];
    if (result.sampleCount > meta.exampleCount || result.groupCount > meta.groupHashes.length || result.groupCount > result.sampleCount
      || result.correctExamples > result.sampleCount || result.correctGroups > result.groupCount || result.correctGroups > result.correctExamples
      || result.groupCount - result.correctGroups > result.sampleCount - result.correctExamples) throw new Error("Calibration field support is inconsistent.");
    const precision = ratio(result.correctGroups, result.groupCount);
    const bound = wilsonLowerBound(result.correctGroups, result.groupCount, adjusted);
    if (precision !== result.precision || bound !== result.lowerBound) throw new Error("Calibration field evidence has been altered.");
    if (result.state === "calibrated") {
      if (artifact.dataKind !== "reviewed" || result.threshold === null || !thresholds.includes(result.threshold)
        || result.sampleCount < artifact.options.minSamples || result.groupCount < artifact.options.minGroups
        || bound === null || bound < artifact.options.targetPrecision || result.reasons.length) throw new Error("Calibration field does not support an accepted threshold.");
    } else if (result.threshold !== null) throw new Error("Uncalibrated fields cannot provide an acceptance threshold.");
  }
  const both = fields.every((field) => artifact.fields[field].state === "calibrated");
  if (artifact.state !== (both ? "calibrated" : "uncalibrated") || artifact.productionReady !== (both && artifact.dataKind === "reviewed")) throw new Error("Calibration aggregate status is inconsistent.");
  if (typeof expectedModel !== "string") {
    const model = validateLocalClassifierModel(expectedModel);
    if (artifact.trainingFingerprint !== hash(model.training)) throw new Error("Calibration training metadata does not match this model.");
    if (modelHasSynthetic(model) && artifact.dataKind !== "synthetic") throw new Error("Synthetic training cannot be labeled production-reviewed.");
    const ids = new Set(model.training.exampleIds.map((id) => hash(id)));
    const groups = new Set(model.training.merchantGroups.map(groupHash));
    if (meta.exampleHashes.some((id) => ids.has(id)) || meta.groupHashes.some((group) => groups.has(group))) throw new Error("Calibration overlaps training provenance.");
    if (meta.earliestOccurredAt && timestamp(meta.earliestOccurredAt) <= Math.max(timestamp(model.training.latestOccurredAt), timestamp(model.training.latestReviewedAt))) throw new Error("Calibration is not forward-only with respect to training annotation availability.");
  }
  return artifact;
}

export function evaluateLearnedClassifier(rawModel: LocalClassifierModel, raw: ValidatedExample[], rawCalibration?: CalibrationArtifact) {
  const model = validateLocalClassifierModel(rawModel), examples = checkedExamples(raw);
  const calibration = rawCalibration ? validateCalibrationArtifact(rawCalibration, model) : undefined;
  assertHeldOut(model, examples, calibration);
  const synthetic = modelHasSynthetic(model) || examples.some((example) => example.synthetic === true) || calibration?.dataKind === "synthetic";
  const predictions = examples.map((example) => ({ example, prediction: predictLocalClassifier(model, example.features) }));
  const reports = {} as Record<Field, { labeledCount: number; predictedCount: number; correctCount: number; rawAccuracyOnPredicted: number | null;
    endToEndAccuracy: number | null; acceptedCount: number; acceptedCorrectCount: number; acceptedPrecision: number | null; acceptedGroupCount: number; acceptedCorrectGroups: number }>;
  for (const field of fields) {
    const labeled = predictions.filter(({ example }) => example.provenance.approvedFields.includes(field));
    let predictedCount = 0, correctCount = 0, acceptedCount = 0, acceptedCorrectCount = 0;
    const acceptedGroups = new Map<string, boolean>();
    for (const { example, prediction } of labeled) {
      const head = prediction[field], correct = head.label === example.decision[field];
      if (head.label !== null) { predictedCount++; if (correct) correctCount++; }
      const calibrated = calibration?.fields[field];
      const accepted = !synthetic && calibration?.dataKind === "reviewed" && calibrated?.state === "calibrated"
        && calibrated.threshold !== null && isEligiblePrediction(head, calibration.eligibility) && head.rawScore! >= calibrated.threshold;
      if (accepted) {
        acceptedCount++; if (correct) acceptedCorrectCount++;
        const group = groupKey(example.merchantGroup);
        acceptedGroups.set(group, (acceptedGroups.get(group) ?? true) && correct);
      }
    }
    reports[field] = { labeledCount: labeled.length, predictedCount, correctCount,
      rawAccuracyOnPredicted: ratio(correctCount, predictedCount), endToEndAccuracy: ratio(correctCount, labeled.length),
      acceptedCount, acceptedCorrectCount, acceptedPrecision: ratio(acceptedCorrectCount, acceptedCount),
      acceptedGroupCount: acceptedGroups.size, acceptedCorrectGroups: [...acceptedGroups.values()].filter(Boolean).length };
  }
  return { version: 1, modelVersion: model.version, state: examples.length ? "evaluated" as const : "insufficient_data" as const,
    dataKind: synthetic ? "synthetic" as const : "reviewed" as const, exampleCount: examples.length,
    groupCount: new Set(examples.map((example) => groupKey(example.merchantGroup))).size, fields: reports,
    warnings: [
      ...(synthetic ? ["Synthetic data exercises code paths; it does not establish production precision or unlock acceptance."] : []),
      ...(!calibration ? ["No calibration supplied; all acceptance gates remain closed."] : []),
      ...(!examples.length ? ["No independent forward test examples are available."] : []),
    ] };
}

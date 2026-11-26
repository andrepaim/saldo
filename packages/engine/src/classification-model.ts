import { createHash } from "node:crypto";
import { z } from "zod";
import type { ClassificationFeatures, ReviewedDecision } from "./classification-provider.js";
import { validationError } from "@saldo/core/errors";

export const LOCAL_CLASSIFIER_LIMITS = {
  examples: 10_000, description: 500, vocabulary: 4_096, textFeatures: 192,
  contextTerms: 12, contextTermLength: 64, labels: 128, modelBytes: 12 * 1024 * 1024,
} as const;
const MAX_TERM_COUNT = 3;
/** Version 6 keys exact-merchant rules on a stable account pseudonym (B13).
 * Models trained with version 5 or older have rules that can never match. */
const FEATURE_VERSION = 6;
export const STALE_MODEL_MESSAGE = "This local classifier model was trained with an older feature version whose exact-merchant rules cannot match. Export reviewed examples again (saldo classifier export-reviewed) and retrain it";
const CLASSIFICATIONS = ["expense", "income", "internal_transfer", "investment", "debt_payment", "other"] as const;

export type ValidatedExample = {
  id: string;
  merchantGroup: string;
  occurredAt: string;
  features: ClassificationFeatures;
  decision: ReviewedDecision;
  provenance: { kind: "human_review"; reviewId: string; reviewedAt: string; approvedFields: Array<"classification" | "category"> };
  synthetic?: boolean;
};

export type NaiveBayesHead = {
  labels: string[];
  documentCounts: number[];
  tokenTotals: number[];
  // Sorted sparse vocabulary-index/count pairs avoid dynamic label object keys
  // and keep a complete, inspectable model well within the serialized budget.
  tokenCounts: Array<Array<[number, number]>>;
  exampleCount: number;
};
export type ExactMerchantRule = { key: string; label: string; support: number };

export type LocalClassifierModel = {
  formatVersion: 1;
  algorithm: "hybrid-exact-naive-bayes";
  version: string;
  featureVersion: 6;
  trainedAt: string;
  training: {
    exampleCount: number;
    exampleIds: string[];
    merchantGroups: string[];
    latestOccurredAt: string;
    latestReviewedAt: string;
    syntheticExampleCount: number;
  };
  vocabulary: string[];
  heads: { classification: NaiveBayesHead; category: NaiveBayesHead };
  exactMerchants: { classification: ExactMerchantRule[]; category: ExactMerchantRule[] };
  sourceCategories: { classification: ExactMerchantRule[]; category: ExactMerchantRule[] };
};

export type HeadPrediction = {
  label: string | null;
  scores: Record<string, number>;
  rawScore: number | null;
  margin: number | null;
  knownFeatureFraction: number;
  scoreKind: "normalized_class_score" | "exact_merchant" | "source_category";
};
export type LocalClassifierPrediction = { modelVersion: string; classification: HeadPrediction; category: HeadPrediction };

function validDate(value: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  return calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day
    && Number.isFinite(Date.parse(value));
}
const dateSchema = z.string().max(35).refine(validDate, "A valid ISO date or timestamp is required.");
const identifier = z.string().trim().min(1).max(200);
const labelSchema = z.string().trim().min(1).max(80);
const featuresSchema = z.object({
  id: identifier, description: z.string().trim().min(1).max(LOCAL_CLASSIFIER_LIMITS.description),
  amount: z.number().finite().min(-1e12).max(1e12), currency: z.string().regex(/^[A-Za-z]{3}$/), date: dateSchema,
  accountId: identifier, accountType: z.string().trim().min(1).max(40), transactionType: z.string().trim().min(1).max(40),
  rail: z.string().trim().max(40).nullable(), category: labelSchema, classification: z.enum(CLASSIFICATIONS),
  excludeFromSpending: z.boolean(), hasOverride: z.boolean(), status: z.string().trim().min(1).max(40), isForecast: z.boolean(),
  purchaseDate: dateSchema.nullable(), totalInstallments: z.number().int().min(1).max(1_000).nullable(),
  installmentNumber: z.number().int().min(1).max(1_000).nullable(),
  planningMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), projectId: identifier.nullable(),
});
const reviewedDecisionSchema = z.object({
  classification: z.enum(CLASSIFICATIONS), category: labelSchema, excludeFromSpending: z.boolean(),
  projectId: identifier.nullable(), note: z.string().max(500).nullable().optional(),
});
const exampleSchema = z.object({
  id: identifier, merchantGroup: identifier, occurredAt: dateSchema, features: featuresSchema,
  decision: reviewedDecisionSchema,
  provenance: z.object({ kind: z.literal("human_review"), reviewId: identifier, reviewedAt: dateSchema,
    approvedFields: z.array(z.enum(["classification", "category"])).min(1).max(2)
      .refine((fields) => new Set(fields).size === fields.length, "Approved fields must be unique.") }).strict(),
  synthetic: z.boolean().optional(),
}).strict();

export const validatedExamplesSchema = z.array(exampleSchema).min(1).max(LOCAL_CLASSIFIER_LIMITS.examples).superRefine((examples, context) => {
  const ids = new Set<string>(), reviewIds = new Set<string>();
  for (const example of examples) {
    if (ids.has(example.id) || reviewIds.has(example.provenance.reviewId)) {
      context.addIssue({ code: "custom", message: "Example and human-review identities must be unique." });
    }
    ids.add(example.id); reviewIds.add(example.provenance.reviewId);
    if (Date.parse(example.provenance.reviewedAt) < Date.parse(example.occurredAt)) {
      context.addIssue({ code: "custom", message: "A human review cannot precede the recorded occurrence." });
    }
  }
});

function byteSize(value: unknown) {
  try { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
  catch { throw validationError("Classifier input must be serializable JSON."); }
}

export function validateExamples(raw: unknown): ValidatedExample[] {
  if (byteSize(raw) > 32 * 1024 * 1024) throw validationError("Validated examples exceed the local training input budget.");
  const result = validatedExamplesSchema.safeParse(raw);
  if (!result.success) throw validationError("Invalid training examples: bounded transaction features and unique explicit human-review provenance are required.");
  return result.data as ValidatedExample[];
}

const stopWords = new Set([
  "pix", "ted", "doc", "boleto", "debit", "credit", "enviado", "enviada", "recebido", "recebida", "pagamento",
  "payment", "purchase", "transaction", "transacao", "transfer", "transferencia", "store", "shop", "merchant",
  "account", "category", "classification", "project", "review", "id", "the", "and", "for", "from", "para", "por", "com", "de", "da", "do",
]);

const normalizedText = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
export function merchantGroupKey(features: Pick<ClassificationFeatures, "description" | "accountType" | "transactionType" | "rail">) {
  const description = normalizedText(features.description).replace(/\s+\d{1,2}\/\d{1,2}\s*$/, "")
    .replace(/\d+/g, "#").replace(/[^a-z#]+/g, " ").trim().replace(/\s+/g, " ");
  return createHash("sha256").update(JSON.stringify({ description, accountType: features.accountType,
    direction: features.transactionType, rail: features.rail })).digest("hex");
}
const ACCOUNT_PSEUDONYM = /^acct_[a-f0-9]{64}$/;
/** The stable, unsalted pseudonym of an account ID. Export writes it into
 * examples.json and the exact-merchant key uses it, so training and prediction
 * agree. An ID that is already a pseudonym is returned unchanged. It never
 * leaves private artifacts (examples, models). */
export function pseudonymousAccountId(accountId: string): string {
  return ACCOUNT_PSEUDONYM.test(accountId) ? accountId : `acct_${createHash("sha256").update(`saldo:account:${accountId}`).digest("hex")}`;
}
export function exactMerchantKey(features: Pick<ClassificationFeatures, "description" | "accountId" | "accountType" | "transactionType" | "rail" | "currency">) {
  const description = normalizedText(features.description).replace(/\s+\d{1,2}\/\d{1,2}\s*$/, "").trim().replace(/\s+/g, " ");
  return createHash("sha256").update(JSON.stringify({ description, accountId: pseudonymousAccountId(features.accountId), accountType: features.accountType,
    direction: features.transactionType, rail: features.rail, currency: features.currency })).digest("hex");
}
function sourceCategoryKey(features: Pick<ClassificationFeatures, "category" | "accountType" | "transactionType" | "rail">) {
  return createHash("sha256").update(JSON.stringify({ category: normalizedText(features.category).trim(), accountType: features.accountType,
    direction: features.transactionType, rail: features.rail })).digest("hex");
}
function words(value: string) {
  const text = normalizedText(value).replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, " ");
  return (text.match(/[a-z]{2,40}/g) ?? []).filter((word) => !stopWords.has(word)).slice(0, 48);
}

function contextWords(contextTerms: string[]) {
  if (contextTerms.length > LOCAL_CLASSIFIER_LIMITS.contextTerms) throw validationError("Too many local context descriptors.");
  return contextTerms.flatMap((term) => {
    if (typeof term !== "string" || term.length > LOCAL_CLASSIFIER_LIMITS.contextTermLength) throw validationError("Local context descriptors exceed the feature budget.");
    // Only public merchant descriptors, never opaque IDs, URLs, field names or
    // arbitrary key/value instructions, may add second-pass model evidence.
    if (!/^[\p{L}\s'-]+$/u.test(term) || /\b(id|account|transaction|category|classification|project|review)\b/i.test(term)) return [];
    return words(term);
  }).slice(0, 24);
}

function featureVector(features: ClassificationFeatures, contextTerms: string[] = []) {
  const textWords = [...words(features.description), ...contextWords(contextTerms)];
  const vector = new Map<string, number>();
  const add = (token: string, count = 1) => vector.set(token, Math.min(MAX_TERM_COUNT, (vector.get(token) ?? 0) + count));
  for (const word of textWords) add(`w:${word}`, 2);
  const grams = textWords.map((word) => {
    const padded = `^${word}$`, result: string[] = [];
    for (const size of [3, 4]) for (let offset = 0; offset <= padded.length - size; offset++) result.push(`c:${padded.slice(offset, offset + size)}`);
    return result;
  });
  // Round-robin keeps later descriptors useful even when an earlier merchant
  // name is long. Distinct features and repetitions have independent caps.
  for (let offset = 0; offset < 80 && vector.size < LOCAL_CLASSIFIER_LIMITS.textFeatures; offset++) {
    for (const group of grams) {
      if (vector.size >= LOCAL_CLASSIFIER_LIMITS.textFeatures) break;
      if (group[offset]) add(group[offset]);
    }
  }
  const metadata = (name: string, value: string, allowed?: string[]) => {
    const normalized = value.trim().toUpperCase();
    add(`m:${name}:${allowed && !allowed.includes(normalized) ? "OTHER" : normalized}`);
  };
  metadata("account", features.accountType, ["BANK", "CREDIT", "INVESTMENT", "LOAN"]);
  metadata("direction", features.transactionType, ["DEBIT", "CREDIT"]);
  metadata("rail", features.rail ?? "UNKNOWN", ["PIX", "TED", "DOC", "BOLETO", "DEBIT", "CREDIT", "CARD", "CASH", "UNKNOWN"]);
  metadata("currency", features.currency);
  const amount = Math.abs(features.amount);
  metadata("amount", amount < 10 ? "UNDER10" : amount < 50 ? "10TO49" : amount < 200 ? "50TO199"
    : amount < 1_000 ? "200TO999" : amount < 5_000 ? "1000TO4999" : "5000PLUS");
  // A hashed exact descriptor gives recurring merchants a strong local signal
  // without retaining their name as a standalone model token. Grouped
  // evaluation holds this same signature out when measuring new merchants.
  metadata("merchant", exactMerchantKey(features).slice(0, 16).toUpperCase());
  // The imported category is legitimate source evidence only before a user
  // override exists. Hashing keeps category names out of the model vocabulary;
  // corrected/effective labels are never fed back as predictive features.
  if (!features.hasOverride) metadata("sourcecat", createHash("sha256").update(normalizedText(features.category).trim()).digest("hex").slice(0, 16).toUpperCase());
  return vector;
}

function buildHead(examples: ValidatedExample[], vectors: Map<string, Map<string, number>>, vocabulary: Map<string, number>, field: "classification" | "category"): NaiveBayesHead {
  const approved = examples.filter((example) => example.provenance.approvedFields.includes(field));
  const labels = [...new Set(approved.map((example) => example.decision[field]))].sort();
  if (labels.length > LOCAL_CLASSIFIER_LIMITS.labels) throw validationError("The training label count exceeds the model budget.");
  const labelIndex = new Map(labels.map((label, index) => [label, index]));
  const counts = labels.map(() => new Map<number, number>()), documentCounts = labels.map(() => 0), tokenTotals = labels.map(() => 0);
  for (const example of approved) {
    const index = labelIndex.get(example.decision[field])!;
    documentCounts[index]++;
    for (const [token, count] of vectors.get(example.id)!) {
      const tokenIndex = vocabulary.get(token);
      if (tokenIndex == null) continue;
      counts[index].set(tokenIndex, (counts[index].get(tokenIndex) ?? 0) + count);
      tokenTotals[index] += count;
    }
  }
  return { labels, documentCounts, tokenTotals, tokenCounts: counts.map((count) => [...count].sort(([left], [right]) => left - right)), exampleCount: approved.length };
}

function buildExactRules(examples: ValidatedExample[], field: "classification" | "category"): ExactMerchantRule[] {
  const groups = new Map<string, { labels: Set<string>; support: number }>();
  for (const example of examples.filter((row) => row.provenance.approvedFields.includes(field))) {
    const key = exactMerchantKey(example.features), group = groups.get(key) ?? { labels: new Set<string>(), support: 0 };
    group.labels.add(example.decision[field]); group.support++; groups.set(key, group);
  }
  return [...groups].flatMap(([key, group]) => group.labels.size === 1 ? [{ key, label: [...group.labels][0], support: group.support }] : [])
    .sort((left, right) => left.key.localeCompare(right.key));
}
function buildSourceCategoryRules(examples: ValidatedExample[], field: "classification" | "category"): ExactMerchantRule[] {
  const groups = new Map<string, { labels: Set<string>; support: number }>();
  const generic = /^(?:uncategorized|transfers?|transfer\s*-\s*pix|same person transfer|other|others)$/i;
  for (const example of examples.filter((row) => !row.features.hasOverride && !generic.test(row.features.category.trim())
    && row.provenance.approvedFields.includes(field))) {
    const key = sourceCategoryKey(example.features), group = groups.get(key) ?? { labels: new Set<string>(), support: 0 };
    group.labels.add(example.decision[field]); group.support++; groups.set(key, group);
  }
  return [...groups].flatMap(([key, group]) => group.labels.size === 1 ? [{ key, label: [...group.labels][0], support: group.support }] : [])
    .sort((left, right) => left.key.localeCompare(right.key));
}

function contentVersion(model: Omit<LocalClassifierModel, "version" | "trainedAt">) {
  return createHash("sha256").update(JSON.stringify(model)).digest("hex");
}

export function trainLocalClassifier(rawExamples: ValidatedExample[], options: { trainedAt?: string } = {}): LocalClassifierModel {
  const examples = validateExamples(rawExamples).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const trainedAt = options.trainedAt ?? new Date().toISOString();
  if (!validDate(trainedAt)) throw validationError("The model training timestamp must be a valid ISO date.");
  const vectors = new Map(examples.map((example) => [example.id, featureVector(example.features)]));
  const frequencies = new Map<string, number>();
  for (const vector of vectors.values()) for (const token of vector.keys()) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
  const vocabulary = [...frequencies].sort(([left, a], [right, b]) => b - a || (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, LOCAL_CLASSIFIER_LIMITS.vocabulary).map(([token]) => token).sort();
  const vocabularyIndex = new Map(vocabulary.map((token, index) => [token, index]));
  const latestOccurredAt = examples.reduce((latest, example) => Date.parse(example.occurredAt) > Date.parse(latest) ? example.occurredAt : latest, examples[0].occurredAt);
  const latestReviewedAt = examples.reduce((latest, example) => Date.parse(example.provenance.reviewedAt) > Date.parse(latest)
    ? example.provenance.reviewedAt : latest, examples[0].provenance.reviewedAt);
  const content: Omit<LocalClassifierModel, "version" | "trainedAt"> = {
    formatVersion: 1, algorithm: "hybrid-exact-naive-bayes", featureVersion: 6,
    training: { exampleCount: examples.length, exampleIds: examples.map((example) => example.id),
      merchantGroups: [...new Set(examples.map((example) => example.merchantGroup))].sort(), latestOccurredAt, latestReviewedAt,
      syntheticExampleCount: examples.filter((example) => example.synthetic).length },
    vocabulary,
    heads: { classification: buildHead(examples, vectors, vocabularyIndex, "classification"), category: buildHead(examples, vectors, vocabularyIndex, "category") },
    exactMerchants: { classification: buildExactRules(examples, "classification"), category: buildExactRules(examples, "category") },
    sourceCategories: { classification: buildSourceCategoryRules(examples, "classification"), category: buildSourceCategoryRules(examples, "category") },
  };
  const model: LocalClassifierModel = { ...content, version: contentVersion(content), trainedAt };
  if (byteSize(model) > LOCAL_CLASSIFIER_LIMITS.modelBytes) throw validationError("The trained model exceeds the serialized size budget.");
  return model;
}

const tokenCount = z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples * MAX_TERM_COUNT * (LOCAL_CLASSIFIER_LIMITS.textFeatures + 5));
const headSchema = z.object({
  labels: z.array(labelSchema).max(LOCAL_CLASSIFIER_LIMITS.labels),
  documentCounts: z.array(z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples)).max(LOCAL_CLASSIFIER_LIMITS.labels),
  tokenTotals: z.array(tokenCount).max(LOCAL_CLASSIFIER_LIMITS.labels),
  tokenCounts: z.array(z.array(z.tuple([z.number().int().min(0).max(LOCAL_CLASSIFIER_LIMITS.vocabulary - 1), tokenCount]))
    .max(LOCAL_CLASSIFIER_LIMITS.vocabulary)).max(LOCAL_CLASSIFIER_LIMITS.labels),
  exampleCount: z.number().int().min(0).max(LOCAL_CLASSIFIER_LIMITS.examples),
}).strict();
const modelSchema = z.object({
  formatVersion: z.literal(1), algorithm: z.literal("hybrid-exact-naive-bayes"), featureVersion: z.literal(6),
  version: z.string().regex(/^[a-f0-9]{64}$/), trainedAt: dateSchema,
  training: z.object({ exampleCount: z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples),
    exampleIds: z.array(identifier).min(1).max(LOCAL_CLASSIFIER_LIMITS.examples),
    merchantGroups: z.array(identifier).min(1).max(LOCAL_CLASSIFIER_LIMITS.examples), latestOccurredAt: dateSchema, latestReviewedAt: dateSchema,
    syntheticExampleCount: z.number().int().min(0).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict(),
  vocabulary: z.array(z.string().max(90).regex(/^(?:w:[a-z]{2,40}|c:[a-z^$]{3,4}|m:(?:account|direction|rail|currency|amount|sourcecat|merchant):[A-Z0-9_-]{1,40})$/))
    .min(1).max(LOCAL_CLASSIFIER_LIMITS.vocabulary),
  heads: z.object({ classification: headSchema, category: headSchema }).strict(),
  exactMerchants: z.object({ classification: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), label: labelSchema,
    support: z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict()).max(LOCAL_CLASSIFIER_LIMITS.examples),
    category: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), label: labelSchema,
      support: z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict()).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict(),
  sourceCategories: z.object({ classification: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), label: labelSchema,
    support: z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict()).max(LOCAL_CLASSIFIER_LIMITS.examples),
    category: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), label: labelSchema,
      support: z.number().int().min(1).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict()).max(LOCAL_CLASSIFIER_LIMITS.examples) }).strict(),
}).strict();

const sortedUnique = (values: string[]) => values.every((value, index) => index === 0 || values[index - 1] < value);

export function validateLocalClassifierModel(raw: unknown): LocalClassifierModel {
  if (byteSize(raw) > LOCAL_CLASSIFIER_LIMITS.modelBytes) throw validationError("The local model exceeds the serialized size budget.");
  const stated = typeof raw === "object" && raw !== null ? (raw as { featureVersion?: unknown }).featureVersion : undefined;
  if (typeof stated === "number" && Number.isInteger(stated) && stated < FEATURE_VERSION) {
    throw validationError(`${STALE_MODEL_MESSAGE} (model feature version ${stated}, required ${FEATURE_VERSION}).`);
  }
  const parsed = modelSchema.safeParse(raw);
  if (!parsed.success) throw validationError("Invalid or unsupported local classifier model.");
  const model = parsed.data as LocalClassifierModel;
  const { training, vocabulary } = model;
  if (!sortedUnique(vocabulary) || !sortedUnique(training.exampleIds) || !sortedUnique(training.merchantGroups)
    || training.exampleIds.length !== training.exampleCount || training.syntheticExampleCount > training.exampleCount) {
    throw validationError("The model training manifest or vocabulary is inconsistent.");
  }
  if (Date.parse(training.latestReviewedAt) < Date.parse(training.latestOccurredAt)) {
    throw validationError("The model label availability cutoff precedes its latest transaction occurrence.");
  }
  for (const [field, head] of Object.entries(model.heads)) {
    if (!sortedUnique(head.labels) || head.documentCounts.length !== head.labels.length || head.tokenTotals.length !== head.labels.length
      || head.tokenCounts.length !== head.labels.length || head.exampleCount > training.exampleCount
      || head.documentCounts.reduce((sum, count) => sum + count, 0) !== head.exampleCount
      || (field === "classification" && head.labels.some((label) => !CLASSIFICATIONS.includes(label as typeof CLASSIFICATIONS[number])))) {
      throw validationError("The model class counts are inconsistent.");
    }
    for (let index = 0; index < head.labels.length; index++) {
      const counts = head.tokenCounts[index];
      if (!counts.length || counts.some(([token, count], position) => token >= vocabulary.length || (position > 0 && counts[position - 1][0] >= token)
        || count > head.documentCounts[index] * MAX_TERM_COUNT) || counts.reduce((sum, [, count]) => sum + count, 0) !== head.tokenTotals[index]) {
        throw validationError("The model token counts are inconsistent.");
      }
    }
  }
  for (const field of ["classification", "category"] as const) {
    for (const rules of [model.exactMerchants[field], model.sourceCategories[field]]) if (!rules.every((rule, index) =>
      (index === 0 || rules[index - 1].key < rule.key) && model.heads[field].labels.includes(rule.label))) {
      throw validationError("The exact evidence rules are inconsistent.");
    }
  }
  const { version, trainedAt: _trainedAt, ...content } = model;
  if (version !== contentVersion(content)) throw validationError("The local model fingerprint does not match its contents.");
  return model;
}

function predictHead(head: NaiveBayesHead, vocabulary: string[], vector: Map<string, number>): HeadPrediction {
  const result: HeadPrediction = { label: null, scores: Object.create(null) as Record<string, number>, rawScore: null,
    margin: null, knownFeatureFraction: 0, scoreKind: "normalized_class_score" };
  if (head.labels.length < 2 || head.exampleCount < 4) return result;
  const index = new Map(vocabulary.map((token, position) => [token, position]));
  const counts = head.tokenCounts.map((tokens) => new Map(tokens));
  const active = new Set(head.tokenCounts.flatMap((tokens) => tokens.map(([token]) => token)));
  const text = [...vector.keys()].filter((token) => !token.startsWith("m:"));
  const knownText = text.filter((token) => {
    const tokenIndex = index.get(token);
    return tokenIndex != null && active.has(tokenIndex);
  });
  result.knownFeatureFraction = text.length ? Math.round(knownText.length / text.length * 10_000) / 10_000 : 0;
  const useful = knownText.filter((token) => {
    const tokenIndex = index.get(token)!;
    const support = counts.map((count) => count.get(tokenIndex) ?? 0);
    return support.some((value) => value > 0) && support.some((value) => value === 0);
  });
  const knownWord = useful.some((token) => token.startsWith("w:"));
  if (useful.length < 2 || result.knownFeatureFraction < .08 || (!knownWord && (useful.length < 4 || result.knownFeatureFraction < .12))) return result;
  const known = [...vector].flatMap(([token, count]): Array<[number, number]> => {
    const tokenIndex = index.get(token);
    return tokenIndex != null && active.has(tokenIndex) ? [[tokenIndex, count]] : [];
  });
  const logs = head.labels.map((_label, position) => {
    let value = Math.log((head.documentCounts[position] + 1) / (head.exampleCount + head.labels.length));
    for (const [tokenIndex, count] of known) value += count * Math.log(((counts[position].get(tokenIndex) ?? 0) + 1) / (head.tokenTotals[position] + active.size));
    return value;
  });
  const max = Math.max(...logs), exponents = logs.map((value) => Math.exp(value - max)), total = exponents.reduce((sum, value) => sum + value, 0);
  const ranked = head.labels.map((label, position) => ({ label, position, score: exponents[position] / total }))
    .sort((left, right) => right.score - left.score || (left.label < right.label ? -1 : 1));
  for (const item of ranked) result.scores[item.label] = item.score;
  result.rawScore = ranked[0].score;
  result.margin = ranked[0].score - ranked[1].score;
  if (head.documentCounts[ranked[0].position] >= 2 && result.margin > 1e-12) result.label = ranked[0].label;
  return result;
}

export function predictLocalClassifier(model: LocalClassifierModel, rawFeatures: ClassificationFeatures, contextTerms: string[] = []): LocalClassifierPrediction {
  // Model loading is explicitly validated once by callers; prediction remains
  // bounded. Identifiers/source labels enter only through hashed evidence keys;
  // projects, notes, reviewed labels and supplied split groups are never features.
  const parsed = featuresSchema.safeParse(rawFeatures);
  if (!parsed.success) throw validationError("Invalid transaction features for the local classifier.");
  const features = parsed.data as ClassificationFeatures, vector = featureVector(features, contextTerms), key = exactMerchantKey(features);
  const predict = (field: "classification" | "category") => {
    const merchant = model.exactMerchants[field].find((rule) => rule.key === key);
    const source = !merchant && !features.hasOverride ? model.sourceCategories[field].find((rule) => rule.key === sourceCategoryKey(features)) : undefined;
    const exact = merchant ?? source;
    return exact ? { label: exact.label, scores: { [exact.label]: 1 }, rawScore: 1, margin: 1,
      knownFeatureFraction: 1, scoreKind: merchant ? "exact_merchant" as const : "source_category" as const }
      : predictHead(model.heads[field], model.vocabulary, vector);
  };
  return { modelVersion: model.version, classification: predict("classification"), category: predict("category") };
}
